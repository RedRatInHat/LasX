//! The active crop has a non-interactive border, independent of NexQ's global
//! screen-share setting. Only the UI thread creates, replaces and drops HWNDs.
use super::{display_key, failed, region_rect, Area, Rect, UserError};
use std::cell::RefCell;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};
use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, SetWindowRgn, UpdateWindow, HGDIOBJ, RGN_DIFF, RGN_ERROR,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetWindowDisplayAffinity, IsWindowVisible, RegisterClassW,
    SetLayeredWindowAttributes, SetWindowDisplayAffinity, ShowWindow, LWA_ALPHA, SW_SHOWNOACTIVATE,
    WDA_EXCLUDEFROMCAPTURE, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    WS_EX_TRANSPARENT, WS_POPUP,
};

thread_local! {
    static CURRENT: RefCell<Option<Outline>> = const { RefCell::new(None) };
}

fn protected(hwnd: HWND) -> bool {
    let mut affinity = 0;
    // SAFETY: Win32 validates the handle and writes a single DWORD.
    unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) }.is_ok() && affinity == WDA_EXCLUDEFROMCAPTURE.0
}

pub(crate) fn protect(hwnd: HWND) -> Result<(), UserError> {
    // Always set and read it back while the window is still hidden.
    unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) }.map_err(|_| failed())?;
    protected(hwnd).then_some(()).ok_or_else(failed)
}

pub(super) struct Outline {
    pub(super) hwnd: HWND,
    bounds: Rect,
}

impl Drop for Outline {
    fn drop(&mut self) {
        // SAFETY: this thread created and exclusively owns the popup.
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

unsafe extern "system" fn outline_proc(hwnd: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    // The outline never handles user input.
    unsafe { DefWindowProcW(hwnd, message, w, l) }
}

impl Outline {
    pub(super) fn show(bounds: Rect) -> Result<Self, UserError> {
        let _dpi = super::screen::platform::DpiAwareThread::new();
        let (width, height) = (bounds.width(), bounds.height());
        if width < 2 || height < 2 {
            return Err(failed());
        }
        static CLASS: OnceLock<bool> = OnceLock::new();
        let name = w!("NexQAssistAreaOutline");
        // SAFETY: a process-lifetime window class with the system procedure.
        // A successful registration transfers the background brush to the class.
        unsafe {
            let module = GetModuleHandleW(None).map_err(|_| failed())?;
            if !*CLASS.get_or_init(|| {
                let brush = CreateSolidBrush(COLORREF(0x00ff_b335));
                if brush.is_invalid() {
                    return false;
                }
                let class = WNDCLASSW {
                    lpfnWndProc: Some(outline_proc),
                    hInstance: module.into(),
                    lpszClassName: name,
                    hbrBackground: brush,
                    ..Default::default()
                };
                if RegisterClassW(&class) != 0 {
                    return true;
                }
                let _ = DeleteObject(HGDIOBJ(brush.0));
                false
            }) {
                return Err(failed());
            }
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED,
                name,
                w!(""),
                WS_POPUP,
                bounds.left,
                bounds.top,
                width,
                height,
                None,
                None,
                Some(module.into()),
                None,
            )
            .map_err(|_| failed())?;
            let outline = Self { hwnd, bounds };
            SetLayeredWindowAttributes(hwnd, COLORREF(0), 170, LWA_ALPHA).map_err(|_| failed())?;
            let stroke = 3.min(width / 2).min(height / 2);
            let outer = CreateRectRgn(0, 0, width, height);
            let inner = CreateRectRgn(stroke, stroke, width - stroke, height - stroke);
            let ok = !outer.is_invalid()
                && !inner.is_invalid()
                && CombineRgn(Some(outer), Some(outer), Some(inner), RGN_DIFF) != RGN_ERROR;
            let _ = DeleteObject(HGDIOBJ(inner.0));
            // Only a successful SetWindowRgn transfers ownership of outer.
            if !ok || SetWindowRgn(hwnd, Some(outer), false) == 0 {
                let _ = DeleteObject(HGDIOBJ(outer.0));
                return Err(failed());
            }
            protect(hwnd)?;
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = UpdateWindow(hwnd);
            if !outline.visible_at(bounds) {
                return Err(failed());
            }
            Ok(outline)
        }
    }

    pub(super) fn visible_at(&self, bounds: Rect) -> bool {
        let mut r = windows::Win32::Foundation::RECT::default();
        let _dpi = super::screen::platform::DpiAwareThread::new();
        self.bounds == bounds
            && protected(self.hwnd)
            && unsafe {
                IsWindowVisible(self.hwnd).as_bool()
                    && windows::Win32::UI::WindowsAndMessaging::GetWindowRect(self.hwnd, &mut r).is_ok()
                    && (r.left, r.top, r.right, r.bottom) == (bounds.left, bounds.top, bounds.right, bounds.bottom)
            }
    }
}

async fn on_ui(
    app: &AppHandle,
    action: impl FnOnce() -> Result<(), UserError> + Send + 'static,
) -> Result<(), UserError> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(action());
    })
    .map_err(|_| failed())?;
    rx.await.map_err(|_| failed())?
}

pub(super) async fn replace(app: &AppHandle, meeting_id: String, area: Option<Area>) -> Result<(), UserError> {
    let handle = app.clone();
    on_ui(app, move || {
        let state = handle.state::<crate::state::AppState>();
        if !state.meeting_active.load(std::sync::atomic::Ordering::SeqCst)
            || !super::super::meeting_commands::live_meeting_is(&state, &meeting_id)
        {
            return Err(failed());
        }
        let next = area
            .map(|area| {
                if display_key(area.monitor)? != area.display {
                    return Err(failed());
                }
                Outline::show(region_rect(area.monitor, area.crop).ok_or_else(failed)?)
            })
            .transpose()?;
        CURRENT.with(|current| current.replace(next));
        Ok(())
    })
    .await
}

pub(super) async fn check(app: &AppHandle, area: &Area) -> Result<(), UserError> {
    let bounds = region_rect(area.monitor, area.crop).ok_or_else(failed)?;
    on_ui(app, move || {
        CURRENT
            .with(|current| current.borrow().as_ref().is_some_and(|frame| frame.visible_at(bounds)))
            .then_some(())
            .ok_or_else(failed)
    })
    .await
}

pub(crate) fn clear(app: &AppHandle) {
    let _ = app.run_on_main_thread(|| {
        CURRENT.with(|current| current.take());
    });
}
