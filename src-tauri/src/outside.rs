//! Escritorio: abrir una carpeta o una página con el programa que el sistema tenga para eso.

use std::process::Command;
use std::time::Duration;

/// Puede tardar algo más de un segundo: no llamar desde el hilo principal.
pub fn open(target: impl AsRef<std::ffi::OsStr>) -> std::io::Result<()> {
    let program = if cfg!(windows) { "explorer" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let mut cmd = Command::new(program);
    cmd.arg(target);
    if let Ok(appdir) = std::env::var("APPDIR") {
        leave_appimage(&mut cmd, &appdir, std::env::vars_os());
    }
    let mut child = cmd.spawn()?;
    // `xdg-open` termina enseguida, y con error si no hay con qué abrirlo. Si sigue en marcha es que lo
    // abrió. (`explorer` siempre da error, hasta cuando funciona.)
    let looks = if cfg!(windows) { 0 } else { 15 };
    for _ in 0..looks {
        if let Some(end) = child.try_wait()? {
            return if end.success() { Ok(()) } else { Err(std::io::Error::other("no hay programa para abrirlo")) };
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    // Sin recogerlo quedaría un proceso zombi.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Un AppImage cambia las variables del entorno para usar sus propias bibliotecas. A otro programa
/// no le sirven, y dejan de existir al cerrar Muiska: se las quita y deja las del sistema.
fn leave_appimage(cmd: &mut Command, appdir: &str, vars: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>) {
    for (key, value) in vars {
        let value = value.to_string_lossy();
        if !value.contains(appdir) {
            continue;
        }
        let rest: Vec<&str> = value.split(':').filter(|p| !p.is_empty() && !p.contains(appdir)).collect();
        if rest.is_empty() {
            cmd.env_remove(key);
        } else {
            cmd.env(key, rest.join(":"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn other_programs_do_not_see_the_appimage() {
        let vars = [
            ("PATH", "/tmp/.mount_Mu/usr/bin:/usr/bin:/bin"),
            ("GTK_PATH", "/tmp/.mount_Mu/usr/lib/gtk-3.0"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_Mu/usr/lib/:/tmp/.mount_Mu/lib/:"),
            ("HOME", "/home/x"),
        ];
        let mut cmd = Command::new("nada");
        leave_appimage(&mut cmd, "/tmp/.mount_Mu", vars.iter().map(|(k, v)| (k.into(), v.into())));
        let mut got: Vec<_> = cmd.get_envs().map(|(k, v)| (k.to_str().unwrap(), v.and_then(|v| v.to_str()))).collect();
        got.sort();
        assert_eq!(got, [("GTK_PATH", None), ("LD_LIBRARY_PATH", None), ("PATH", Some("/usr/bin:/bin"))]);
    }
}
