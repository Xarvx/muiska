fn main() {
    // Usado por ytdlp.rs para encontrar el sidecar en desarrollo.
    println!(
        "cargo:rustc-env=MUISKA_TARGET_TRIPLE={}",
        std::env::var("TARGET").expect("cargo define TARGET")
    );
    // Los temas incluidos y el puente de temas van dentro del binario (include_dir!/include_str!).
    println!("cargo:rerun-if-changed=../themes");
    println!("cargo:rerun-if-changed=assets");
    // Windows da 1 MB de pila al hilo principal (Linux, 8): los comandos de la app pasan por él.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bins=/STACK:8388608");
    }
    tauri_build::build()
}
