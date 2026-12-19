fn main() {
    // Usado por ytdlp.rs para encontrar el sidecar en desarrollo.
    println!(
        "cargo:rustc-env=MUISKA_TARGET_TRIPLE={}",
        std::env::var("TARGET").expect("cargo define TARGET")
    );
    // Los temas incluidos y el puente de temas van dentro del binario (include_dir!/include_str!).
    println!("cargo:rerun-if-changed=../themes");
    println!("cargo:rerun-if-changed=assets");
    tauri_build::build()
}
