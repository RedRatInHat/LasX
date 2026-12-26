//! One-shot images for a user-initiated Assist turn on Windows.
//! Listing a source never starts capture. Window pixels come only from a
//! GraphicsCaptureItem, never from a desktop rectangle behind the target.

mod outline;
use super::screen_capture_commands::{self as screen, Frame, GrabStop, Rect};
use super::{screen_picker_commands, stealth_commands};
use crate::audio::process_loopback::{exe_icon, process_exe_path};
use crate::llm::cli_agent::protocol::{validate_images, ImageAttachment, MAX_IMAGES};
use crate::state::AppState;
use crate::user_error::UserError;
use base64::Engine;
pub(crate) use outline::{clear as clear_outline, protect};
use serde::{Deserialize, Serialize};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::atomic::Ordering;
use std::sync::OnceLock;
use std::time::Duration;
use tauri::{AppHandle, State, Window};
use windows::core::{Interface, BOOL, HSTRING, PCWSTR};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession};
use windows::Graphics::DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat};
use windows::Graphics::Imaging::SoftwareBitmap;
use windows::Storage::Streams::{Buffer, DataReader};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HMODULE, HWND, LPARAM, RECT};
use windows::Win32::Graphics::{
    Direct3D::D3D_DRIVER_TYPE_HARDWARE,
    Direct3D11::{D3D11CreateDevice, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION},
    Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
    Dxgi::IDXGIDevice,
    Gdi::{
        EnumDisplayDevicesW, GetMonitorInfoW, MonitorFromRect, DISPLAY_DEVICEW, MONITORINFOEXW, MONITOR_DEFAULTTONULL,
    },
};
use windows::Win32::System::{
    Com::CoIncrementMTAUsage,
    Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    WinRT::{
        Direct3D11::CreateDirect3D11DeviceFromDXGIDevice, Graphics::Capture::IGraphicsCaptureItemInterop,
        RoGetActivationFactory, RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
    },
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowDisplayAffinity, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    EDD_GET_DEVICE_INTERFACE_NAME,
};

fn failed() -> UserError {
    UserError::new("screen.captureFailed")
}

fn allowed(window: &Window, state: &AppState) -> Result<(), UserError> {
    screen::check_allowed(window.label(), state.meeting_active.load(Ordering::SeqCst))
}

#[derive(Serialize)]
pub struct WindowChoice {
    id: String,
    app: String,
    group: String,
    title: String,
    minimized: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Area {
    monitor: Rect,
    crop: Rect,
    display: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    Window { id: String },
    Application { ids: Vec<String> },
    Area { area: Area },
    Screen { area: Area },
}

// Opaque, local comparison keys. Do not pass executable paths to the webview.
fn key(value: impl Hash) -> String {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn process_start(pid: u32) -> Option<u64> {
    // SAFETY: a limited query on a live process, with four writable FILETIMEs.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let times = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user);
        let _ = CloseHandle(handle);
        times.ok()?;
        Some((u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime))
    }
}

fn describe(hwnd: HWND) -> Option<WindowChoice> {
    // SAFETY: Win32 validates the window handle. No pointers outlive this call.
    unsafe {
        let mut pid = 0;
        let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if thread == 0 || pid == std::process::id() || !IsWindowVisible(hwnd).as_bool() {
            return None;
        }
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4).ok()?;
        let mut affinity = 0;
        if cloaked != 0 || (GetWindowDisplayAffinity(hwnd, &mut affinity).is_ok() && affinity != 0) {
            return None;
        }
        let mut title = [0u16; 512];
        let count = GetWindowTextW(hwnd, &mut title);
        if count <= 0 {
            return None;
        }
        let path = process_exe_path(pid)?;
        let app = std::path::Path::new(&path).file_stem()?.to_string_lossy().into_owned();
        let group = key(path);
        // A title may change (editor tabs), but a reopened process or window is a new source.
        Some(WindowChoice {
            id: key((hwnd.0 as usize, thread, pid, process_start(pid)?, &group)),
            app,
            group,
            title: String::from_utf16_lossy(&title[..count as usize]),
            minimized: IsIconic(hwnd).as_bool(),
        })
    }
}

fn windows() -> Result<Vec<(HWND, WindowChoice)>, UserError> {
    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
        // SAFETY: EnumWindows invokes the callback synchronously on the calling thread.
        unsafe { &mut *(data.0 as *mut Vec<HWND>) }.push(hwnd);
        BOOL(1)
    }
    let mut handles = Vec::<HWND>::new();
    unsafe { EnumWindows(Some(collect), LPARAM((&mut handles as *mut Vec<HWND>) as isize)) }.map_err(|_| failed())?;
    Ok(handles
        .into_iter()
        .filter_map(|h| describe(h).map(|w| (h, w)))
        .collect())
}

#[tauri::command]
pub async fn list_assist_windows(window: Window, state: State<'_, AppState>) -> Result<Vec<WindowChoice>, UserError> {
    allowed(&window, &state)?;
    tokio::task::spawn_blocking(|| Ok(windows()?.into_iter().map(|(_, w)| w).collect()))
        .await
        .map_err(|_| failed())?
}

// Check the display identity as well as its physical bounds. An unplugged
// monitor must not silently redirect a saved rectangle to another display.
fn display_key(monitor: Rect) -> Result<String, UserError> {
    let _dpi = screen::platform::DpiAwareThread::new();
    let rect = RECT {
        left: monitor.left,
        top: monitor.top,
        right: monitor.right,
        bottom: monitor.bottom,
    };
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    let mut device = DISPLAY_DEVICEW {
        cb: size_of::<DISPLAY_DEVICEW>() as u32,
        ..Default::default()
    };
    // SAFETY: both Win32 output structures specify their allocated size.
    unsafe {
        let handle = MonitorFromRect(&rect, MONITOR_DEFAULTTONULL);
        if handle.is_invalid() || !GetMonitorInfoW(handle, &mut info.monitorInfo).as_bool() {
            return Err(failed());
        }
        let actual = info.monitorInfo.rcMonitor;
        if (actual.left, actual.top, actual.right, actual.bottom) != (rect.left, rect.top, rect.right, rect.bottom) {
            return Err(failed());
        }
        if !EnumDisplayDevicesW(
            PCWSTR(info.szDevice.as_ptr()),
            0,
            &mut device,
            EDD_GET_DEVICE_INTERFACE_NAME,
        )
        .as_bool()
        {
            return Err(failed());
        }
    }
    Ok(key((info.szDevice, device.DeviceID)))
}

fn whole_monitor(monitor: Rect) -> Result<Rect, UserError> {
    let right = monitor
        .right
        .checked_sub(monitor.left)
        .filter(|&v| v > 0)
        .ok_or_else(failed)?;
    let bottom = monitor
        .bottom
        .checked_sub(monitor.top)
        .filter(|&v| v > 0)
        .ok_or_else(failed)?;
    Ok(Rect {
        left: 0,
        top: 0,
        right,
        bottom,
    })
}

#[derive(Serialize)]
pub struct ScreenChoice {
    area: Area,
    preview: Option<String>,
}

fn thumbnail(frame: Frame) -> Option<String> {
    let (png, _) = screen::encode_png(frame, 320).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    ))
}

#[tauri::command]
pub async fn list_assist_screens(
    window: Window,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<ScreenChoice>, UserError> {
    allowed(&window, &state)?;
    let _turn = state.screen_picker.begin().ok_or_else(failed)?;
    let excluded = stealth_commands::window_handles(&app);
    let result = tokio::task::spawn_blocking(move || {
        let (mut monitors, _) = screen::monitor_layout(&app)?;
        monitors.sort_by_key(|m| ((m.left, m.top) != (0, 0), m.left, m.top));
        let _guard = stealth_commands::leave_out_of_capture(&excluded);
        monitors
            .into_iter()
            .map(|monitor| {
                let area = Area {
                    monitor,
                    crop: whole_monitor(monitor)?,
                    display: display_key(monitor)?,
                };
                let preview = screen::platform::grab_rects(&[monitor], &GrabStop::default())
                    .ok()
                    .and_then(|mut frames| frames.pop())
                    .and_then(thumbnail);
                if display_key(monitor)? != area.display {
                    return Err(failed());
                }
                Ok(ScreenChoice { area, preview })
            })
            .collect::<Result<Vec<_>, UserError>>()
    })
    .await
    .map_err(|_| failed())??;
    allowed(&window, &state)?;
    Ok(result)
}

fn region_rect(monitor: Rect, crop: Rect) -> Option<Rect> {
    let rect = Rect {
        left: monitor.left.checked_add(crop.left)?,
        top: monitor.top.checked_add(crop.top)?,
        right: monitor.left.checked_add(crop.right)?,
        bottom: monitor.top.checked_add(crop.bottom)?,
    };
    (crop.left >= 0
        && crop.top >= 0
        && crop.left < crop.right
        && crop.top < crop.bottom
        && rect.right <= monitor.right
        && rect.bottom <= monitor.bottom)
        .then_some(rect)
}

#[tauri::command]
pub async fn pick_assist_area(
    window: Window,
    app: AppHandle,
    state: State<'_, AppState>,
    picker_hint: String,
) -> Result<Option<Area>, UserError> {
    allowed(&window, &state)?;
    let Some((_, monitor, crop)) =
        screen_picker_commands::pick_with_bounds(&app, &state.screen_picker, picker_hint, true).await?
    else {
        return Ok(None);
    };
    // Only geometry is returned. No desktop pixels were copied.
    allowed(&window, &state)?;
    Ok(Some(Area {
        monitor,
        crop,
        display: display_key(monitor)?,
    }))
}

#[tauri::command]
pub async fn set_assist_outline(
    window: Window,
    app: AppHandle,
    state: State<'_, AppState>,
    meeting_id: String,
    area: Option<Area>,
    dark: bool,
    off_label: String,
) -> Result<(), UserError> {
    allowed(&window, &state)?;
    outline::replace(&app, meeting_id, area, dark, off_label).await
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: paired with a successful RoInitialize on this blocking worker.
        unsafe { RoUninitialize() };
    }
}

fn capture_device() -> windows::core::Result<IDirect3DDevice> {
    let mut device = None;
    // SAFETY: the system chooses the adapter and writes to a valid output slot.
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )?;
        let dxgi: IDXGIDevice = device.ok_or_else(windows::core::Error::from_thread)?.cast()?;
        CreateDirect3D11DeviceFromDXGIDevice(&dxgi)?.cast()
    }
}

fn window_frame(device: &IDirect3DDevice, hwnd: HWND, timeout: Duration) -> windows::core::Result<Frame> {
    // SAFETY: CreateForWindow uses the handle of the matched top-level window only.
    let item: GraphicsCaptureItem = unsafe {
        let factory: IGraphicsCaptureItemInterop =
            RoGetActivationFactory(&HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureItem"))?;
        factory.CreateForWindow(hwnd)?
    };
    capture_item(device, item, timeout)
}

fn capture_item(
    device: &IDirect3DDevice,
    item: GraphicsCaptureItem,
    timeout: Duration,
) -> windows::core::Result<Frame> {
    let size = item.Size()?;
    let invalid = || windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL);
    if size.Width <= 0 || size.Height <= 0 || i64::from(size.Width) * i64::from(size.Height) > 40_000_000 {
        return Err(invalid());
    }
    let pool =
        Direct3D11CaptureFramePool::CreateFreeThreaded(device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size)?;
    let session = pool.CreateCaptureSession(&item)?;
    let result = (|| {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
            let _ = tx.try_send(());
            Ok(())
        }))?;
        let _ = session.SetIsCursorCaptureEnabled(false);
        session.StartCapture()?;
        rx.recv_timeout(timeout).map_err(|_| invalid())?;
        let frame = pool.TryGetNextFrame()?;
        let actual = frame.ContentSize()?;
        if size.Width != actual.Width || size.Height != actual.Height {
            return Err(invalid());
        }
        let bitmap = SoftwareBitmap::CreateCopyFromSurfaceAsync(&frame.Surface()?)?.join()?;
        let mut bgra = vec![0; size.Width as usize * size.Height as usize * 4];
        let buffer = Buffer::Create(bgra.len() as u32)?;
        bitmap.CopyToBuffer(&buffer)?;
        DataReader::FromBuffer(&buffer)?.ReadBytes(&mut bgra)?;
        Ok(Frame {
            width: size.Width as u32,
            height: size.Height as u32,
            bgra,
        })
    })();
    // Close capture on success, driver errors and timeouts alike.
    let _ = session.Close();
    let _ = pool.Close();
    result
}

fn select_windows<'a>(
    choices: &'a [(HWND, WindowChoice)],
    ids: &[String],
) -> Result<Vec<&'a (HWND, WindowChoice)>, UserError> {
    if ids.is_empty() || ids.len() > MAX_IMAGES {
        return Err(failed());
    }
    let mut selected = Vec::new();
    let mut group = None;
    for (index, id) in ids.iter().enumerate() {
        let found = choices.iter().find(|(_, w)| w.id == *id).ok_or_else(failed)?;
        let window = &found.1;
        if window.minimized || ids[..index].contains(id) || group.is_some_and(|g| g != &window.group) {
            return Err(failed());
        }
        group = Some(&window.group);
        selected.push(found);
    }
    Ok(selected)
}

fn attachment(frame: Frame) -> Result<ImageAttachment, UserError> {
    let max_bytes = crate::llm::cli_agent::protocol::MAX_IMAGE_BASE64_LEN / 4 * 3;
    let png = screen::attachment_png(frame, max_bytes)?;
    Ok(ImageAttachment {
        media_type: "image/png".into(),
        data: base64::engine::general_purpose::STANDARD.encode(png),
    })
}

fn open_device() -> Result<(Apartment, IDirect3DDevice), UserError> {
    // windows-rs caches agile WinRT factories for the process lifetime. Keep the MTA
    // alive for that same lifetime: otherwise the last worker's RoUninitialize can
    // unload GraphicsCapture.dll and the next request calls a stale factory.
    static MTA: OnceLock<bool> = OnceLock::new();
    if !*MTA.get_or_init(|| unsafe { CoIncrementMTAUsage().is_ok() }) {
        return Err(failed());
    }
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| failed())?;
    let _apartment = Apartment;
    if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
        return Err(failed());
    }
    let device = capture_device().map_err(|_| failed())?;
    Ok((_apartment, device))
}

#[derive(Serialize)]
pub struct WindowPreview {
    id: String,
    icon: Option<String>,
    preview: Option<String>,
}

fn preview_windows(ids: Vec<String>) -> Result<Vec<WindowPreview>, UserError> {
    if ids.is_empty() || ids.len() > 4 {
        return Err(failed());
    }
    let choices = windows()?;
    let device = open_device().ok();
    Ok(ids
        .into_iter()
        .filter_map(|id| {
            let (hwnd, w) = choices.iter().find(|(_, w)| w.id == id)?;
            let mut pid = 0;
            unsafe {
                GetWindowThreadProcessId(*hwnd, Some(&mut pid));
            }
            let icon = process_exe_path(pid).and_then(|path| exe_icon(&path));
            let preview = device.as_ref().filter(|_| !w.minimized).and_then(|(_, d)| {
                window_frame(d, *hwnd, Duration::from_millis(400))
                    .ok()
                    .and_then(thumbnail)
            });
            let now = describe(*hwnd)?;
            (now.id == id && now.minimized == w.minimized).then_some(WindowPreview { id, icon, preview })
        })
        .collect())
}

#[tauri::command]
pub async fn preview_assist_windows(
    window: Window,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<Vec<WindowPreview>, UserError> {
    allowed(&window, &state)?;
    let items = tokio::task::spawn_blocking(move || preview_windows(ids))
        .await
        .map_err(|_| failed())??;
    allowed(&window, &state)?;
    Ok(items)
}

fn capture_windows(ids: &[String]) -> Result<Vec<ImageAttachment>, UserError> {
    // Resolve the opaque keys against fresh top-level windows. Never accept a raw HWND from JS.
    let choices = windows()?;
    let selected = select_windows(&choices, ids)?;
    let (_apartment, device) = open_device()?;
    let mut images = Vec::with_capacity(selected.len());
    for (handle, _) in &selected {
        let frame = window_frame(&device, *handle, Duration::from_secs(2)).map_err(|_| failed())?;
        images.push(attachment(frame)?);
    }
    // A window may disappear, minimize or be replaced while waiting for another frame.
    for (handle, original) in selected {
        if !describe(*handle).is_some_and(|w| w.id == original.id && !w.minimized) {
            return Err(failed());
        }
    }
    Ok(images)
}

fn capture_area(area: Area, excluded: &[isize]) -> Result<ImageAttachment, UserError> {
    if display_key(area.monitor)? != area.display {
        return Err(failed());
    }
    let rect = region_rect(area.monitor, area.crop).ok_or_else(failed)?;
    let frame = screen::grab_without_nexq(excluded, &[rect], &GrabStop::default())?
        .pop()
        .ok_or_else(failed)?;
    if display_key(area.monitor)? != area.display {
        return Err(failed());
    }
    attachment(frame)
}

#[tauri::command]
pub async fn capture_assist_source(
    window: Window,
    app: AppHandle,
    state: State<'_, AppState>,
    source: Source,
) -> Result<Vec<ImageAttachment>, UserError> {
    allowed(&window, &state)?;
    let _turn = state.screen_picker.begin().ok_or_else(failed)?;
    let pinned = match &source {
        Source::Area { area } => {
            outline::check(&app, area).await?;
            Some(area.clone())
        }
        _ => None,
    };
    let excluded = stealth_commands::window_handles(&app);
    let frames = tokio::task::spawn_blocking(move || match source {
        Source::Window { id } => capture_windows(&[id]),
        Source::Application { ids } => capture_windows(&ids),
        Source::Screen { area } if area.crop != whole_monitor(area.monitor)? => Err(failed()),
        Source::Screen { area } | Source::Area { area } => capture_area(area, &excluded).map(|image| vec![image]),
    })
    .await
    .map_err(|_| failed())??;
    allowed(&window, &state)?;
    // A frame can move or be dismissed while the worker is encoding the PNG.
    if let Some(area) = pinned {
        outline::check(&app, &area).await?;
    }
    validate_images(&frames).map_err(|_| failed())?;
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_is_monitor_relative_and_never_clamps_or_wraps() {
        let monitor = Rect {
            left: -1000,
            top: -90,
            right: 0,
            bottom: 810,
        };
        let crop = Rect {
            left: 10,
            top: 30,
            right: 500,
            bottom: 900,
        };
        assert_eq!(
            region_rect(monitor, crop),
            Some(Rect {
                left: -990,
                top: -60,
                right: -500,
                bottom: 810
            })
        );
        for invalid in [
            Rect { left: -1, ..crop },
            Rect { bottom: 901, ..crop },
            Rect { right: 10, ..crop },
            Rect { top: 900, ..crop },
        ] {
            assert!(region_rect(monitor, invalid).is_none());
        }
        assert!(region_rect(
            Rect {
                left: i32::MAX - 10,
                right: i32::MAX,
                ..monitor
            },
            crop
        )
        .is_none());
    }

    #[test]
    fn whole_screen_preserves_portrait_and_negative_coordinates() {
        let monitor = Rect {
            left: -1080,
            top: -270,
            right: 0,
            bottom: 1650,
        };
        let crop = whole_monitor(monitor).unwrap();
        assert_eq!((crop.width(), crop.height()), (1080, 1920));
        assert_eq!(region_rect(monitor, crop), Some(monitor));
        assert!(whole_monitor(Rect {
            left: i32::MIN,
            right: 10,
            ..monitor
        })
        .is_err());
        assert!(preview_windows(vec!["id".into(); 5]).is_err());
    }

    #[test]
    fn selection_is_explicit_ordered_and_all_or_nothing() {
        let choice = |id: &str, group: &str, minimized| {
            (
                HWND::default(),
                WindowChoice {
                    id: id.into(),
                    group: group.into(),
                    title: "same title".into(),
                    app: "same name".into(),
                    minimized,
                },
            )
        };
        let choices = [
            choice("a", "1", false),
            choice("b", "1", false),
            choice("c", "2", false),
            choice("d", "1", true),
            choice("e", "1", false),
            choice("f", "1", false),
        ];
        let ids = |s: &str| s.split_whitespace().map(str::to_owned).collect::<Vec<_>>();
        let selected = select_windows(&choices, &ids("b a")).unwrap();
        assert_eq!(selected.iter().map(|w| w.1.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        assert!(select_windows(&choices, &ids("b a e")).is_ok());
        for invalid in ["", "a a", "a c", "d", "a closed", "a b e f"] {
            assert!(select_windows(&choices, &ids(invalid)).is_err());
        }
    }

    #[test]
    #[ignore = "requires two overlapping red and blue test windows from a separate process"]
    fn live_assist_sources() {
        use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;
        let _dpi = screen::platform::DpiAwareThread::new();
        let prefix = std::env::var("NEXQ_ASSIST_TEST_TITLE").unwrap();
        assert!(prefix.starts_with("NexQ-fixture-"));
        let choices = windows().unwrap();
        let find = |suffix: &str| {
            choices
                .iter()
                .find(|w| w.1.title == format!("{prefix}-{suffix}"))
                .expect("fixture window")
        };
        let (blue, b) = find("blue");
        let (_, r) = find("red");
        let check = |img: &ImageAttachment, channel: usize| {
            let bytes = base64::engine::general_purpose::STANDARD.decode(&img.data).unwrap();
            let png = image::load_from_memory(&bytes).unwrap().into_rgb8();
            let rgb = png.get_pixel(png.width() / 2, png.height() / 2);
            assert!(rgb[channel] > 200 && rgb[2 - channel] < 50);
        };
        let previews = preview_windows(vec![r.id.clone(), b.id.clone(), "missing".into()]).unwrap();
        assert_eq!(previews.len(), 2);
        for (p, channel) in previews.iter().zip([0, 2]) {
            let data = p
                .preview
                .as_ref()
                .unwrap()
                .strip_prefix("data:image/png;base64,")
                .unwrap();
            let bytes = base64::engine::general_purpose::STANDARD.decode(data).unwrap();
            let png = image::load_from_memory(&bytes).unwrap().into_rgb8();
            assert!(png.width().max(png.height()) <= 320);
            assert!(png.get_pixel(png.width() / 2, png.height() / 2)[channel] > 200);
            assert!(p.icon.as_ref().is_some_and(|s| s.starts_with("data:image/png;base64,")));
        }
        let single = capture_windows(std::slice::from_ref(&r.id)).expect("covered window");
        check(&single[0], 0);
        let images = capture_windows(&[b.id.clone(), r.id.clone()]).expect("application");
        validate_images(&images).unwrap();
        check(&images[0], 2);
        check(&images[1], 0);
        let mut rect = RECT::default();
        unsafe { GetWindowRect(*blue, &mut rect).unwrap() };
        let x = (rect.left + rect.right) / 2;
        let y = (rect.top + rect.bottom) / 2;
        let monitors = screen::platform::monitors();
        let monitor = monitors[screen::pick_monitor(&monitors, x, y).unwrap()];
        let (left, top) = (x - monitor.left - 20, y - monitor.top - 20);
        let crop = Rect {
            left,
            top,
            right: left + 40,
            bottom: top + 40,
        };
        let display = display_key(monitor).unwrap();
        assert!(capture_area(
            Area {
                monitor,
                crop,
                display: String::new()
            },
            &[]
        )
        .is_err());
        let bounds = region_rect(monitor, crop).unwrap();
        outline::Outline::show(
            Area {
                monitor,
                crop,
                display: display.clone(),
            },
            true,
            "Off".into(),
            |_, _| true,
        )
        .unwrap();
        let border = outline::current().unwrap();
        assert!(border.visible_at(bounds));
        assert!(!border.visible_at(monitor));
        unsafe {
            use windows::Win32::Graphics::Dwm::DwmFlush;
            use windows::Win32::UI::WindowsAndMessaging::*;
            let style = GetWindowLongW(border.hwnd, GWL_EXSTYLE) as u32;
            assert_eq!(style & WS_EX_TRANSPARENT.0, 0);
            DwmFlush().unwrap();
        }
        let image = capture_area(Area { monitor, crop, display }, &[]).expect("blue area");
        let bytes = base64::engine::general_purpose::STANDARD.decode(&image.data).unwrap();
        let png = image::load_from_memory(&bytes).unwrap().into_rgb8();
        assert!(
            png.pixels().all(|p| p[2] > 200 && p[1] < 50 && p[0] < 50),
            "a border pixel leaked"
        );
        // Check a second capture path used for display sharing. Inspect only
        // the fixture's pixels in memory, never export or log the desktop.
        let (_apartment, device) = open_device().unwrap();
        let item = unsafe {
            let factory: IGraphicsCaptureItemInterop =
                RoGetActivationFactory(&HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureItem")).unwrap();
            factory
                .CreateForMonitor(MonitorFromRect(&rect, MONITOR_DEFAULTTONULL))
                .unwrap()
        };
        let desktop = capture_item(&device, item, Duration::from_secs(2)).unwrap();
        assert_eq!(
            (desktop.width, desktop.height),
            (monitor.width() as u32, monitor.height() as u32)
        );
        let square = screen_picker_commands::crop_frame(&desktop, crop);
        assert!(
            square
                .bgra
                .chunks_exact(4)
                .all(|p| p[0] > 200 && p[1] < 50 && p[2] < 50),
            "border visible in WGC"
        );
        let hwnd = border.hwnd;
        border.stop();
        drop(border);
        assert!(!unsafe { IsWindowVisible(hwnd) }.as_bool());
        check(&image, 2);
    }
}
