//! Protección de la biblioteca: copias automáticas y recuperación si el archivo se daña.
//!
//! ```text
//! $APPDATA/studio.kxtudios.muiska/
//!     muiska.db
//!     backups/muiska-2026-12-22.db    ← copia diaria (se guardan las 3 últimas)
//!     backups/antes-de-migrar.db      ← la de justo antes de cambiar el esquema
//!     muiska.db.danada-<fecha>        ← lo que había si hubo que recuperar
//! ```

use std::path::{Path, PathBuf};

use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};

const KEEP: usize = 3;
const PRE_MIGRATION: &str = "antes-de-migrar.db";
/// Hasta este tamaño se comprueba en cada arranque (~50 ms); una mayor, una vez al día.
const CHECK_ALWAYS: u64 = 8 * 1024 * 1024;

/// Qué pasó al abrir la biblioteca (para avisar en la interfaz).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Opened {
    Fine,
    /// Estaba dañada y se recuperó esta copia.
    Restored(String),
    /// Estaba dañada y no había ninguna copia útil: se empieza de cero.
    Reset,
}

/// Abre la base; si está dañada la aparta (nunca la borra) y vuelve a la copia más reciente.
pub async fn open_safe(dir: &Path) -> AppResult<(SqlitePool, Opened)> {
    let path = dir.join("muiska.db");
    let err = match try_open(&path, &dir.join("backups")).await {
        Ok(pool) => return Ok((pool, Opened::Fine)),
        Err(e) if is_corrupt(&e) => e,
        Err(e) => return Err(e),
    };
    crate::applog!("[base] dañada: {err}");
    let aside = format!("muiska.db.danada-{}", super::now());
    for ext in ["", "-wal", "-shm"] {
        let from = dir.join(format!("muiska.db{ext}"));
        if from.exists() {
            let to = dir.join(format!("{aside}{ext}"));
            insist(|| std::fs::rename(&from, &to)).await?;
        }
    }
    for copy in copies(&dir.join("backups")) {
        insist(|| std::fs::copy(&copy, &path)).await?;
        if let Ok(pool) = try_open(&path, &dir.join("backups")).await {
            let name = copy.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            crate::applog!("[base] recuperada de {name}");
            return Ok((pool, Opened::Restored(name)));
        }
        for ext in ["", "-wal", "-shm"] {
            let left = dir.join(format!("muiska.db{ext}"));
            if left.exists() {
                let _ = insist(|| std::fs::remove_file(&left)).await;
            }
        }
    }
    Ok((super::open(&path).await?, Opened::Reset))
}

/// Repite la operación hasta ~2 s: Windows puede tardar en soltar un archivo recién cerrado
/// (o tenerlo un antivirus) y mientras tanto responde «en uso por otro proceso».
pub(crate) async fn insist<T>(mut f: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    let mut left = 20;
    loop {
        match f() {
            Err(_) if left > 0 => {
                left -= 1;
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            r => return r,
        }
    }
}

async fn try_open(path: &Path, backups: &Path) -> AppResult<SqlitePool> {
    let existed = path.exists();
    let pool = super::connect_file(path).await?;
    let ready = async {
        if existed {
            let small = std::fs::metadata(path).is_ok_and(|m| m.len() <= CHECK_ALWAYS);
            if small || !todays(backups).exists() {
                check(&pool).await?;
            }
            if super::pending_migrations(&pool).await? {
                // Una actualización va a cambiar el esquema: copia por si algo sale mal.
                if let Err(e) = copy_to(&pool, &backups.join(PRE_MIGRATION)).await {
                    crate::applog!("[base] sin copia previa a la migración: {e}");
                }
            }
        }
        super::migrate(&pool).await
    }
    .await;
    match ready {
        Ok(()) => Ok(pool),
        Err(e) => {
            pool.close().await; // suelta el archivo: en Windows no se podría apartar
            Err(e)
        }
    }
}

async fn check(pool: &SqlitePool) -> AppResult<()> {
    let r: String = sqlx::query_scalar("PRAGMA quick_check(1)").fetch_one(pool).await?;
    if r == "ok" { Ok(()) } else { Err(AppError::DbCorrupt(r)) }
}

fn is_corrupt(e: &AppError) -> bool {
    let code = match e {
        AppError::DbCorrupt(_) => return true,
        AppError::Db(sqlx::Error::Database(d)) => d.code().map(|c| c.into_owned()),
        AppError::Migrate(sqlx::migrate::MigrateError::Execute(sqlx::Error::Database(d))) => d.code().map(|c| c.into_owned()),
        _ => None,
    };
    // SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26 (los extendidos llevan el código base en el byte bajo).
    code.and_then(|c| c.parse::<u32>().ok()).is_some_and(|c| matches!(c & 0xff, 11 | 26))
}

/// Copias disponibles, de la más reciente a la más vieja.
fn copies(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "db"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    v.sort_by(|a, b| b.cmp(a));
    v.into_iter().map(|x| x.1).collect()
}

async fn copy_to(pool: &SqlitePool, dest: &Path) -> AppResult<()> {
    if let Some(d) = dest.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = dest.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    sqlx::query("VACUUM INTO ?1").bind(tmp.to_string_lossy().into_owned()).execute(pool).await?;
    std::fs::rename(&tmp, dest)?;
    Ok(())
}

fn todays(backups: &Path) -> PathBuf {
    backups.join(format!("muiska-{}.db", crate::backup_io::today()))
}

/// Copia diaria. No hace nada si ya existe la de hoy; una base dañada no pisa copias buenas.
pub async fn daily(pool: &SqlitePool, dir: &Path) -> AppResult<()> {
    let backups = dir.join("backups");
    let today = todays(&backups);
    if today.exists() {
        return Ok(());
    }
    check(pool).await?;
    copy_to(pool, &today).await?;
    let dated = copies(&backups).into_iter().filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("muiska-")));
    for old in dated.skip(KEEP) {
        let _ = std::fs::remove_file(old);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("muiska-safety-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[tokio::test]
    async fn restores_last_copy_when_damaged() {
        let d = dir("restore");
        let (pool, how) = open_safe(&d).await.unwrap();
        assert_eq!(how, Opened::Fine);
        crate::db::create_playlist(&pool, "Mi lista").await.unwrap();
        daily(&pool, &d).await.unwrap();
        pool.close().await;

        std::fs::write(d.join("muiska.db"), vec![7u8; 8192]).unwrap();
        let (pool, how) = open_safe(&d).await.unwrap();
        assert!(matches!(how, Opened::Restored(_)), "{how:?}");
        let names: Vec<String> = crate::db::list_playlists(&pool).await.unwrap().into_iter().map(|p| p.name).collect();
        assert_eq!(names, ["Mi lista"]);
        pool.close().await;
        let aside = std::fs::read_dir(&d).unwrap().flatten().any(|e| e.file_name().to_string_lossy().contains("danada"));
        assert!(aside, "la base dañada se aparta, no se borra");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn starts_over_without_copies() {
        let d = dir("reset");
        std::fs::write(d.join("muiska.db"), b"esto no es una base de datos, solo texto suelto").unwrap();
        let (pool, how) = open_safe(&d).await.unwrap();
        assert_eq!(how, Opened::Reset);
        crate::db::create_playlist(&pool, "Nueva").await.unwrap();
        pool.close().await;
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn opens_a_database_from_a_newer_version() {
        let d = dir("newer");
        let (pool, _) = open_safe(&d).await.unwrap();
        sqlx::query("INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) VALUES (9999, 'futura', 1, x'00', 0)")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
        let (pool, how) = open_safe(&d).await.unwrap();
        assert_eq!(how, Opened::Fine);
        pool.close().await;
        let _ = std::fs::remove_dir_all(&d);
    }
}
