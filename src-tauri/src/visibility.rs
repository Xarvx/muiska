//! WebView oculto mientras la ventana está minimizada.
//!
//! WebView2 no se entera de que su ventana se minimizó: sigue pintando a 60 fps cualquier
//! animación (las barras de «sonando», el disco de un tema…) y compite con lo que esté en
//! primer plano, como un juego. Marcarlo invisible hace que Chromium deje de pintar, frene
//! los temporizadores y ponga `document.visibilityState = "hidden"`. El audio no se corta.
//! En Linux y macOS el WebView ya lo detecta solo.

use std::sync::atomic::{AtomicU8, Ordering};

use tauri::{Manager, Runtime, Window};

/// 0 = sin saber, 1 = visible, 2 = oculto. Evita repetir la llamada en cada `Resized`.
static STATE: AtomicU8 = AtomicU8::new(0);

pub fn sync<R: Runtime>(window: &Window<R>) {
    if !cfg!(windows) {
        return;
    }
    let visible = !window.is_minimized().unwrap_or(false);
    let next = if visible { 1 } else { 2 };
    if STATE.swap(next, Ordering::Relaxed) == next {
        return;
    }
    let Some(webview) = window.app_handle().get_webview_window(window.label()) else { return };
    #[cfg(windows)]
    let _ = webview.with_webview(move |w| unsafe {
        if let Err(e) = w.controller().SetIsVisible(visible) {
            eprintln!("[ventana] no se pudo cambiar la visibilidad del WebView: {e}");
        }
    });
    #[cfg(not(windows))]
    let _ = webview;
}
