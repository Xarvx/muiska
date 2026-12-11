fn main() {
    // Usado por ytdlp.rs para encontrar el sidecar en desarrollo.
    println!(
        "cargo:rustc-env=MUISKA_TARGET_TRIPLE={}",
        std::env::var("TARGET").expect("cargo define TARGET")
    );
    tauri_build::build()
}
