//! WebView oculto mientras nadie puede verlo (Windows).
//!
//! WebView2 no se entera de que su ventana se minimizó ni de que otra ventana a pantalla
//! completa (un juego, un video) la tapa: sigue pintando a 60 fps cualquier animación y
//! compite con lo que esté en primer plano. Marcarlo invisible hace que Chromium deje de
//! pintar, frene los temporizadores y ponga `document.visibilityState = "hidden"`. El audio
//! no se corta. En Linux y macOS el WebView ya lo detecta solo.

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, Ordering};

use tauri::{AppHandle, Manager, Runtime, Window};

/// 0 = sin aplicar todavía, 1 = visible, 2 = oculto.
static APPLIED: AtomicU8 = AtomicU8::new(0);
static MINIMIZED: AtomicBool = AtomicBool::new(false);
static COVERED: AtomicBool = AtomicBool::new(false);
/// Veces que Muiska recibió el foco: una muestra tomada antes ya no cuenta.
static FOCUSES: AtomicU32 = AtomicU32::new(0);

/// Llamado en cada `Resized` de la ventana: minimizar / restaurar.
pub fn sync<R: Runtime>(window: &Window<R>) {
    if !cfg!(windows) {
        return;
    }
    MINIMIZED.store(window.is_minimized().unwrap_or(false), Ordering::Relaxed);
    apply(window.app_handle());
}

/// Muiska tiene el foco, así que se ve: se destapa ya, sin esperar al siguiente sondeo.
pub fn focused<R: Runtime>(window: &Window<R>) {
    if !cfg!(windows) {
        return;
    }
    FOCUSES.fetch_add(1, Ordering::Relaxed);
    COVERED.store(false, Ordering::Relaxed);
    sync(window);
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

/// Vigila si la ventana en primer plano es de otro programa y ocupa todo el monitor de Muiska
/// (juego o video a pantalla completa): entonces Muiska no se ve. Hacen falta dos muestras
/// seguidas para ocultar (cambiar de ventana no cuenta) y al destaparse se nota enseguida.
#[cfg(windows)]
pub fn watch<R: Runtime>(app: AppHandle<R>) {
    use std::time::Duration;
    std::thread::spawn(move || {
        let (mut hits, mut focuses) = (0u8, 0u32);
        loop {
            let hidden = COVERED.load(Ordering::Relaxed);
            std::thread::sleep(Duration::from_millis(if hidden { 300 } else { 1500 }));
            if MINIMIZED.load(Ordering::Relaxed) {
                hits = 0;
                continue;
            }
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
            let seen = unsafe { win::covered_by_fullscreen(ours) };
            if focuses != FOCUSES.load(Ordering::Relaxed) {
                focuses = FOCUSES.load(Ordering::Relaxed);
                hits = 0;
            }
            hits = if seen { hits.saturating_add(1) } else { 0 };
            let covered = hits >= 2;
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
        fn GetWindowLongW(h: Hwnd, index: i32) -> i32;
    }

    const MONITOR_DEFAULTTONEAREST: u32 = 2;
    const GA_ROOT: u32 = 2;
    const GWL_EXSTYLE: i32 = -20;
    /// Ventanas que dejan ver o tocar lo de debajo (superposiciones de juegos, grabadores…).
    const SEE_THROUGH: i32 = 0x0008_0000 /* LAYERED */ | 0x20 /* TRANSPARENT */ | 0x80 /* TOOLWINDOW */;

    /// Ventanas del sistema que ocupan el monitor sin taparlo de verdad: el escritorio, la barra
    /// de tareas, Alt+Tab, la vista de tareas, el menú Inicio y el recorte de pantalla.
    const SHELL: &[&str] = &[
        "Progman",
        "WorkerW",
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "MultitaskingViewFrame",
        "TaskSwitcherWnd",
        "ForegroundStaging",
        "XamlExplorerHostIslandWindow",
        "Windows.UI.Core.CoreWindow",
    ];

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
            let mut class = [0u16; 64];
            let n = GetClassNameW(fg, class.as_mut_ptr(), class.len() as i32).max(0) as usize;
            let class = String::from_utf16_lossy(&class[..n]);
            if SHELL.contains(&class.as_str()) || GetWindowLongW(fg, GWL_EXSTYLE) & SEE_THROUGH != 0 {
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
            let (mut r, mut o) = (Rect::default(), Rect::default());
            if GetWindowRect(fg, &mut r) == 0 || GetWindowRect(ours, &mut o) == 0 {
                return false;
            }
            let covers = |a: &Rect, slack: i32| r.left <= a.left + slack && r.top <= a.top + slack && r.right >= a.right - slack && r.bottom >= a.bottom - slack;
            // Pantalla completa: cubre el monitor entero (algunos juegos sobresalen un poco), y con
            // él a Muiska, que podría asomar por otro monitor (los bordes invisibles no cuentan).
            covers(&info.monitor, 0) && covers(&o, 16)
        }
    }
}
