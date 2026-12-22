//! WebView oculto mientras nadie puede verlo (Windows).
//!
//! WebView2 no se entera de que su ventana se minimizó ni de que otra ventana a pantalla
//! completa (un juego, un video) la tapa: sigue pintando a 60 fps cualquier animación y
//! compite con lo que esté en primer plano. Marcarlo invisible hace que Chromium deje de
//! pintar, frene los temporizadores y ponga `document.visibilityState = "hidden"`. El audio
//! no se corta. En Linux y macOS el WebView ya lo detecta solo.

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

use tauri::{AppHandle, Manager, Runtime, Window};

/// 0 = sin aplicar todavía, 1 = visible, 2 = oculto.
static APPLIED: AtomicU8 = AtomicU8::new(0);
static MINIMIZED: AtomicBool = AtomicBool::new(false);
static COVERED: AtomicBool = AtomicBool::new(false);

/// Llamado en cada `Resized` de la ventana: minimizar / restaurar.
pub fn sync<R: Runtime>(window: &Window<R>) {
    if !cfg!(windows) {
        return;
    }
    MINIMIZED.store(window.is_minimized().unwrap_or(false), Ordering::Relaxed);
    apply(window.app_handle());
}

fn apply<R: Runtime>(app: &AppHandle<R>) {
    let visible = !MINIMIZED.load(Ordering::Relaxed) && !COVERED.load(Ordering::Relaxed);
    let next = if visible { 1 } else { 2 };
    if APPLIED.swap(next, Ordering::Relaxed) == next {
        return;
    }
    let Some(webview) = app.webview_windows().into_values().next() else { return };
    #[cfg(windows)]
    let _ = webview.with_webview(move |w| unsafe {
        if let Err(e) = w.controller().SetIsVisible(visible) {
            crate::applog!("[ventana] no se pudo cambiar la visibilidad del WebView: {e}");
        }
    });
    #[cfg(not(windows))]
    let _ = webview;
}

/// Vigila cada 1,5 s si la ventana en primer plano es de otro programa y ocupa todo el
/// monitor de Muiska (juego o video a pantalla completa): entonces Muiska no se ve.
#[cfg(windows)]
pub fn watch<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            let ours = app
                .webview_windows()
                .into_values()
                .next()
                .and_then(|w| w.hwnd().ok())
                .map(|h| h.0 as isize)
                .unwrap_or(0);
            if ours == 0 {
                continue;
            }
            let covered = unsafe { win::covered_by_fullscreen(ours) };
            if COVERED.swap(covered, Ordering::Relaxed) != covered {
                apply(&app);
            }
        }
    });
}

#[cfg(not(windows))]
pub fn watch<R: Runtime>(_app: AppHandle<R>) {}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;

    type Hwnd = isize;

    #[repr(C)]
    #[derive(Default, Clone, Copy, PartialEq, Eq)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct MonitorInfo {
        size: u32,
        monitor: Rect,
        work: Rect,
        flags: u32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetForegroundWindow() -> Hwnd;
        fn GetWindowRect(h: Hwnd, r: *mut Rect) -> i32;
        fn MonitorFromWindow(h: Hwnd, flags: u32) -> *mut c_void;
        fn GetMonitorInfoW(m: *mut c_void, info: *mut MonitorInfo) -> i32;
        fn GetWindowThreadProcessId(h: Hwnd, pid: *mut u32) -> u32;
        fn GetClassNameW(h: Hwnd, buf: *mut u16, len: i32) -> i32;
        fn IsWindowVisible(h: Hwnd) -> i32;
        fn GetAncestor(h: Hwnd, flags: u32) -> Hwnd;
    }

    const MONITOR_DEFAULTTONEAREST: u32 = 2;
    const GA_ROOT: u32 = 2;

    /// ¿La ventana en primer plano es de otro proceso, a pantalla completa y en el mismo
    /// monitor que `ours`?
    pub unsafe fn covered_by_fullscreen(ours: Hwnd) -> bool {
        unsafe {
            let fg = GetForegroundWindow();
            if fg == 0 || IsWindowVisible(fg) == 0 {
                return false;
            }
            let fg = GetAncestor(fg, GA_ROOT);
            if fg == ours {
                return false;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(fg, &mut pid);
            if pid == std::process::id() {
                return false;
            }
            // El escritorio y la barra de tareas «ocupan» la pantalla, pero no tapan nada.
            let mut class = [0u16; 64];
            let n = GetClassNameW(fg, class.as_mut_ptr(), class.len() as i32).max(0) as usize;
            let class = String::from_utf16_lossy(&class[..n]);
            if matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
                return false;
            }
            let mon = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
            if mon.is_null() || mon != MonitorFromWindow(ours, MONITOR_DEFAULTTONEAREST) {
                return false;
            }
            let mut info = MonitorInfo { size: std::mem::size_of::<MonitorInfo>() as u32, monitor: Rect::default(), work: Rect::default(), flags: 0 };
            if GetMonitorInfoW(mon, &mut info) == 0 {
                return false;
            }
            let mut r = Rect::default();
            if GetWindowRect(fg, &mut r) == 0 {
                return false;
            }
            // Pantalla completa: cubre el monitor entero (algunos juegos sobresalen un poco).
            r.left <= info.monitor.left && r.top <= info.monitor.top && r.right >= info.monitor.right && r.bottom >= info.monitor.bottom
        }
    }
}
