//! A shaped Win32 popup for an Assist crop. Only the ring, handles and bar
//! are in its window region. The centre passes input to the desktop.
mod draw;
mod geometry;
#[cfg(test)]
mod tests;
use super::{display_key, failed, region_rect, screen, Area, Rect, UserError};
use geometry::{Action, Drag, Layout};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};
use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, EndPaint, InvalidateRect, MonitorFromRect, UpdateWindow, MONITOR_DEFAULTTONULL, PAINTSTRUCT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetCapture, ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT,
};
use windows::Win32::UI::WindowsAndMessaging::*;

thread_local! {
    static CURRENT: RefCell<Option<Rc<Outline>>> = const { RefCell::new(None) };
}

pub(super) fn current() -> Option<Rc<Outline>> {
    // DestroyWindow can re-enter the procedure during thread-local teardown.
    CURRENT.try_with(|slot| slot.borrow().clone()).ok().flatten()
}

fn install(next: Option<Rc<Outline>>) -> Option<Rc<Outline>> {
    CURRENT.with(|slot| slot.replace(next))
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

fn dpi(m: Rect) -> u32 {
    let r = RECT {
        left: m.left,
        top: m.top,
        right: m.right,
        bottom: m.bottom,
    };
    let (mut x, mut y) = (0, 0);
    unsafe {
        let monitor = MonitorFromRect(&r, MONITOR_DEFAULTTONULL);
        if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y).is_ok() && x > 0 {
            x
        } else {
            96
        }
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Edit<'a> {
    meeting_id: &'a str,
    previous: &'a Area,
    area: Option<&'a Area>,
}

pub(super) struct Outline {
    pub(super) hwnd: HWND,
    area: RefCell<Area>,
    layout: Cell<Layout>,
    drag: Cell<Option<Drag>>,
    displays: RefCell<Vec<Rect>>,
    hot: Cell<bool>,
    dark: bool,
    off: String,
    publish: Box<dyn Fn(&Area, Option<&Area>) -> bool>,
}

impl Drop for Outline {
    fn drop(&mut self) {
        // SAFETY: this thread created and exclusively owns the popup.
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

const MOUSE_LEAVE: u32 = 0x02a3;

unsafe extern "system" fn outline_proc(hwnd: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    // Win32 calls back synchronously on capture, repaint and destruction.
    // Keep a strong reference without holding a borrow across Win32 calls.
    if let Some(outline) = current().filter(|o| o.hwnd == hwnd) {
        if let Some(result) = outline.handle(message, w, l) {
            return result;
        }
    }
    unsafe { DefWindowProcW(hwnd, message, w, l) }
}

impl Outline {
    pub(super) fn show(
        area: Area,
        dark: bool,
        off: String,
        publish: impl Fn(&Area, Option<&Area>) -> bool + 'static,
    ) -> Result<(), UserError> {
        let _dpi = screen::platform::DpiAwareThread::new();
        let m = area.monitor;
        let bounds = region_rect(m, area.crop).ok_or_else(failed)?;
        if display_key(m)? != area.display || bounds.width() < 2 || bounds.height() < 2 {
            return Err(failed());
        }
        let layout = Layout::new(m, area.crop, dpi(m));
        static CLASS: OnceLock<bool> = OnceLock::new();
        let name = w!("NexQAssistAreaOutline");
        // SAFETY: the UI thread owns the window. It is created hidden and
        // protected before a single pixel of the interactive frame is shown.
        unsafe {
            let module = GetModuleHandleW(None).map_err(|_| failed())?;
            if !*CLASS.get_or_init(|| {
                RegisterClassW(&WNDCLASSW {
                    lpfnWndProc: Some(outline_proc),
                    hInstance: module.into(),
                    lpszClassName: name,
                    ..Default::default()
                }) != 0
            }) {
                return Err(failed());
            }
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
                name,
                w!(""),
                WS_POPUP,
                m.left,
                m.top,
                m.width(),
                m.height(),
                None,
                None,
                Some(module.into()),
                None,
            )
            .map_err(|_| failed())?;
            let outline = Rc::new(Self {
                hwnd,
                area: RefCell::new(area),
                layout: Cell::new(layout),
                drag: Cell::new(None),
                displays: RefCell::new(Vec::new()),
                hot: Cell::new(false),
                dark,
                off,
                publish: Box::new(publish),
            });
            SetLayeredWindowAttributes(hwnd, COLORREF(0), 224, LWA_ALPHA).map_err(|_| failed())?;
            draw::shape(hwnd, layout)?;
            protect(hwnd)?;
            let previous = install(Some(outline.clone()));
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            outline.repaint();
            if !outline.visible_at(bounds) {
                install(previous);
                return Err(failed());
            }
            Ok(())
        }
    }

    pub(super) fn visible_at(&self, bounds: Rect) -> bool {
        let mut r = RECT::default();
        let _dpi = screen::platform::DpiAwareThread::new();
        let layout = self.layout.get();
        let m = layout.monitor;
        self.drag.get().is_none()
            && region_rect(m, layout.crop) == Some(bounds)
            && protected(self.hwnd)
            && unsafe {
                IsWindowVisible(self.hwnd).as_bool()
                    && GetWindowRect(self.hwnd, &mut r).is_ok()
                    && (r.left, r.top, r.right, r.bottom) == (m.left, m.top, m.right, m.bottom)
            }
    }

    fn repaint(&self) {
        unsafe {
            let _ = InvalidateRect(Some(self.hwnd), None, false);
            let _ = UpdateWindow(self.hwnd);
        }
    }

    fn position(&self, monitor: Rect, crop: Rect) -> Result<(), UserError> {
        let prev = self.layout.get();
        if prev.monitor == monitor && prev.crop == crop {
            return Ok(());
        }
        let scale = if monitor == prev.monitor {
            prev.dpi
        } else {
            dpi(monitor)
        };
        let next = Layout::new(monitor, crop, scale);
        if monitor != prev.monitor {
            unsafe {
                SetWindowPos(
                    self.hwnd,
                    Some(HWND_TOPMOST),
                    monitor.left,
                    monitor.top,
                    monitor.width(),
                    monitor.height(),
                    SWP_NOACTIVATE | SWP_NOREDRAW,
                )
                .map_err(|_| failed())?;
            }
        }
        draw::shape(self.hwnd, next)?;
        self.layout.set(next);
        self.repaint();
        Ok(())
    }

    pub(super) fn stop(&self) {
        install(None);
        unsafe {
            let _ = ShowWindow(self.hwnd, SW_HIDE);
        }
        (self.publish)(&self.area.borrow(), None);
    }

    fn finish(&self, commit: bool, hit: Option<Action>) {
        let Some(drag) = self.drag.take() else { return };
        unsafe {
            if GetCapture() == self.hwnd {
                let _ = ReleaseCapture();
            }
        }
        if drag.action == Action::Stop {
            if commit && hit == Some(Action::Stop) {
                self.stop();
            }
            return;
        }
        let l = self.layout.get();
        if l == drag.start {
            return;
        }
        if commit {
            if let Ok(display) = display_key(l.monitor) {
                let next = Area {
                    monitor: l.monitor,
                    crop: l.crop,
                    display,
                };
                let original = self.area.borrow().clone();
                if (l.monitor != original.monitor || next.display == original.display)
                    && (self.publish)(&original, Some(&next))
                {
                    self.area.replace(next);
                    return;
                }
            }
        }
        if self.position(drag.start.monitor, drag.start.crop).is_err() {
            self.stop();
        }
    }

    fn move_to(&self, drag: Drag, point: POINT) -> bool {
        let (monitor, crop) = drag.update(point, &self.displays.borrow());
        if self.position(monitor, crop).is_err() {
            self.stop();
            return false;
        }
        true
    }

    fn handle(&self, msg: u32, w: WPARAM, l: LPARAM) -> Option<LRESULT> {
        let layout = self.layout.get();
        let local = POINT {
            x: l.0 as i16 as i32,
            y: (l.0 >> 16) as i16 as i32,
        };
        let point = POINT {
            x: local.x + layout.monitor.left,
            y: local.y + layout.monitor.top,
        };
        let hit = layout.hit(local);
        // SAFETY: hwnd is owned on this thread for the duration of this callback.
        unsafe {
            match msg {
                WM_PAINT => {
                    let mut ps = PAINTSTRUCT::default();
                    let dc = BeginPaint(self.hwnd, &mut ps);
                    draw::paint(dc, layout, self.dark, &self.off, self.hot.get());
                    let _ = EndPaint(self.hwnd, &ps);
                }
                WM_ERASEBKGND => return Some(LRESULT(1)),
                WM_SETCURSOR => {
                    let mut p = POINT::default();
                    GetCursorPos(&mut p).ok()?;
                    p.x -= layout.monitor.left;
                    p.y -= layout.monitor.top;
                    let cursor = match self.drag.get().map(|d| d.action).or_else(|| layout.hit(p))? {
                        Action::Stop => IDC_HAND,
                        Action::Move => IDC_SIZEALL,
                        Action::Resize(0, _) => IDC_SIZENS,
                        Action::Resize(_, 0) => IDC_SIZEWE,
                        Action::Resize(x, y) if x == y => IDC_SIZENWSE,
                        Action::Resize(..) => IDC_SIZENESW,
                    };
                    SetCursor(Some(LoadCursorW(None, cursor).ok()?));
                    return Some(LRESULT(1));
                }
                WM_LBUTTONDOWN => {
                    let action = hit?;
                    if self.drag.get().is_some() {
                        return None;
                    }
                    SetCapture(self.hwnd);
                    if GetCapture() != self.hwnd {
                        return None;
                    }
                    self.displays.replace(screen::platform::monitors());
                    self.drag.set(Some(Drag {
                        start: layout,
                        action,
                        anchor: point,
                    }));
                }
                WM_MOUSEMOVE => {
                    if let Some(drag) = self.drag.get() {
                        self.move_to(drag, point);
                    } else if self.hot.replace(hit == Some(Action::Stop)) != self.hot.get() {
                        if self.hot.get() {
                            let _ = TrackMouseEvent(&mut TRACKMOUSEEVENT {
                                cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                                dwFlags: TME_LEAVE,
                                hwndTrack: self.hwnd,
                                ..Default::default()
                            });
                        }
                        self.repaint();
                    }
                }
                MOUSE_LEAVE => {
                    if self.hot.replace(false) {
                        self.repaint();
                    }
                }
                WM_LBUTTONUP => {
                    let drag = self.drag.get()?;
                    if self.move_to(drag, point) {
                        self.finish(true, hit);
                    }
                }
                WM_CAPTURECHANGED | WM_RBUTTONDOWN | WM_CANCELMODE => self.finish(false, None),
                WM_KEYDOWN if w.0 == 27 => self.finish(false, None),
                WM_CLOSE | WM_DISPLAYCHANGE => self.stop(),
                _ => return None,
            }
        }
        Some(LRESULT(0))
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

pub(super) async fn replace(
    app: &AppHandle,
    meeting_id: String,
    area: Option<Area>,
    dark: bool,
    off: String,
) -> Result<(), UserError> {
    let handle = app.clone();
    on_ui(app, move || {
        let state = handle.state::<crate::state::AppState>();
        if !state.meeting_active.load(std::sync::atomic::Ordering::SeqCst)
            || !super::super::meeting_commands::live_meeting_is(&state, &meeting_id)
        {
            return Err(failed());
        }
        drop(state);
        if let Some(area) = area {
            Outline::show(area, dark, off, move |previous, area| {
                handle
                    .emit_to(
                        "overlay",
                        "assist_area_changed",
                        Edit {
                            meeting_id: &meeting_id,
                            previous,
                            area,
                        },
                    )
                    .is_ok()
            })
        } else {
            install(None);
            Ok(())
        }
    })
    .await
}

pub(super) async fn check(app: &AppHandle, area: &Area) -> Result<(), UserError> {
    let expected = area.clone();
    on_ui(app, move || {
        let bounds = region_rect(expected.monitor, expected.crop).ok_or_else(failed)?;
        current()
            .is_some_and(|frame| *frame.area.borrow() == expected && frame.visible_at(bounds))
            .then_some(())
            .ok_or_else(failed)
    })
    .await
}

pub(crate) fn clear(app: &AppHandle) {
    let _ = app.run_on_main_thread(|| {
        install(None);
    });
}
