//! Portadas personalizadas de las playlists.
//!
//! La interfaz las recibe como una URL más (`https://muiska.invalid/portada/<hash>`), que
//! resuelve `cover_proxy` leyendo de aquí. El dominio `.invalid` no existe nunca en Internet.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use sqlx::{Sqlite, SqlitePool, Transaction};

use super::playlists::{PlaylistSummary, one};
use crate::cover_proxy::{fnv1a_bytes, sniff};
use crate::error::{AppError, AppResult};

pub const URL_PREFIX: &str = "https://muiska.invalid/portada/";
/// La interfaz la manda recortada a 640 px (~100 KB); esto es solo un tope de seguridad.
const MAX_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn decode(data: &str) -> AppResult<Vec<u8>> {
    let bad = || AppError::Other("No se pudo leer esa imagen".into());
    if data.len() > MAX_BYTES * 4 / 3 + 4 {
        return Err(AppError::Other("La imagen es demasiado grande".into()));
    }
    let bytes = STANDARD.decode(data).map_err(|_| bad())?;
    sniff(&bytes).ok_or_else(bad)?;
    Ok(bytes)
}

pub(super) async fn put(tx: &mut Transaction<'_, Sqlite>, playlist_id: i64, bytes: Vec<u8>) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO playlist_covers (playlist_id, hash, data) VALUES (?1, ?2, ?3)
         ON CONFLICT (playlist_id) DO UPDATE SET hash = excluded.hash, data = excluded.data",
    )
    .bind(playlist_id)
    .bind(format!("{:016x}", fnv1a_bytes(&bytes)))
    .bind(bytes)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Pone (`Some`, en base64) o quita (`None`) la portada propia de una playlist.
pub async fn set_playlist_cover(pool: &SqlitePool, playlist_id: i64, base64: Option<&str>) -> AppResult<PlaylistSummary> {
    super::playlist_source(pool, playlist_id).await?; // ¿sigue existiendo?
    let image = base64.map(decode).transpose()?;
    let mut tx = pool.begin().await?;
    match image {
        Some(b) => put(&mut tx, playlist_id, b).await?,
        None => {
            sqlx::query("DELETE FROM playlist_covers WHERE playlist_id = ?1").bind(playlist_id).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    one(pool, playlist_id).await
}

pub async fn custom_cover(pool: &SqlitePool, hash: &str) -> AppResult<Option<Vec<u8>>> {
    Ok(sqlx::query_scalar("SELECT data FROM playlist_covers WHERE hash = ?1 LIMIT 1").bind(hash).fetch_optional(pool).await?)
}

/// En base64, para el respaldo.
pub(super) async fn encoded(pool: &SqlitePool, playlist_id: i64) -> AppResult<Option<String>> {
    let data: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT data FROM playlist_covers WHERE playlist_id = ?1").bind(playlist_id).fetch_optional(pool).await?;
    Ok(data.map(|d| STANDARD.encode(d)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{create_playlist, delete_playlist, export_backup, import_backup, open_in_memory};

    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3];

    #[tokio::test]
    async fn sets_replaces_backs_up_and_removes_a_cover() {
        let pool = open_in_memory().await.unwrap();
        let id = create_playlist(&pool, "Mía").await.unwrap().id;
        let img = STANDARD.encode(JPEG);
        let p = set_playlist_cover(&pool, id, Some(&img)).await.unwrap();
        assert!(p.custom_cover);
        let url = p.cover_url.unwrap();
        let hash = url.strip_prefix(URL_PREFIX).unwrap();
        assert_eq!(custom_cover(&pool, hash).await.unwrap().as_deref(), Some(JPEG));

        // Ni texto ni base64 roto.
        assert!(set_playlist_cover(&pool, id, Some(&STANDARD.encode("<svg>"))).await.is_err());
        assert!(set_playlist_cover(&pool, id, Some("@@")).await.is_err());

        // Viaja en el respaldo a otra biblioteca.
        let mut b = export_backup(&pool, None).await.unwrap();
        let other = open_in_memory().await.unwrap();
        import_backup(&other, &b).await.unwrap();
        assert_eq!(custom_cover(&other, hash).await.unwrap().as_deref(), Some(JPEG));
        // Una imagen dañada en el archivo no impide recuperar lo demás.
        b.playlists[0].custom_cover = Some("@@".into());
        let third = open_in_memory().await.unwrap();
        assert_eq!(import_backup(&third, &b).await.unwrap().playlists, 1);
        assert_eq!(custom_cover(&third, hash).await.unwrap(), None);

        let p = set_playlist_cover(&pool, id, None).await.unwrap();
        assert!(!p.custom_cover && p.cover_url.is_none());

        set_playlist_cover(&pool, id, Some(&img)).await.unwrap();
        delete_playlist(&pool, id).await.unwrap();
        assert_eq!(custom_cover(&pool, hash).await.unwrap(), None, "se va con su playlist");
    }
}
