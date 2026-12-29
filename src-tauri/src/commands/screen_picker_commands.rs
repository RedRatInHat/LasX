//! The area picker for "Read screen text" and screenshots.
//!
//! On Windows reusable Assist areas are selected over the live desktop, without grabbing pixels.
//! A one-shot capture starts by grabbing every monitor once (NexQ's own windows left out,
//! see `screen_capture_commands`). The frames stay in memory in a [`PickerSlot`]
//! and one borderless window per monitor shows its frame frozen and dimmed. The
//! user drags a rectangle inside one monitor (Enter takes the whole monitor the
//! pointer is on, Esc or a right click cancels). The picker page sends the
//! rectangle in its own CSS pixels; [`selection_to_crop`] maps it onto the
//! original full-resolution frame, and only that crop goes on to OCR or PNG
//! encoding. Nothing is written to disk or logged beyond steps and timings.
//!
//! The picker windows are NexQ windows: they get "Hide from screen share" like
//! the others through the page-load hook and the show hook in
//! `stealth_commands`. They are built hidden, shown once the page has drawn its
//! frame, and destroyed (never hidden) when the pick ends, so no hidden WebView2
//! window ever has its display affinity changed.
//!
//! Who may call what: the commands the picker page uses answer only to windows
//! whose label is `screen-picker-<session>-<monitor>` (and the session must be
//! the open one); cancelling is also open to the overlay. Starting a capture
//! stays with `screen_capture_commands::check_allowed` (overlay, in a meeting).

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{command, AppHandle, Manager, State, Window};
use tokio::sync::{oneshot, Notify};

use crate::commands::screen_capture_commands::{self, Frame, GrabStop, Rect};
use crate::commands::stealth_commands;
use crate::state::AppState;
use crate::user_error::UserError;

/// Windows of a picker are labelled `screen-picker-<session>-<monitor index>`.
pub const LABEL_PREFIX: &str = "screen-picker-";

/// A selection smaller than this (CSS pixels, either side) is ignored.
pub const MIN_SIDE: f64 = 8.0;

/// How long a picker waits for the user before it cancels itself (and how
/// long the desktop may take to hand over the screens).
pub(crate) const PICK_TIMEOUT: Duration = Duration::from_secs(60);

/// How long the picker pages get to draw their frame before the pick fails
/// (a page that never loads would otherwise leave nothing on screen to cancel).
const READY_TIMEOUT: Duration = Duration::from_secs(8);

/// The longest hint line a picker shows.
const MAX_HINT_CHARS: usize = 200;

fn failed() -> UserError {
    UserError::new("screen.captureFailed")
}

pub fn picker_label(session: u64, monitor: usize) -> String {
    format!("{LABEL_PREFIX}{session}-{monitor}")
}

/// `(session, monitor index)` of a picker window label.
pub fn parse_label(label: &str) -> Option<(u64, usize)> {
    let rest = label.strip_prefix(LABEL_PREFIX)?;
    let rest = rest.strip_prefix("live-").unwrap_or(rest);
    let (session, monitor) = rest.split_once('-')?;
    Some((session.parse().ok()?, monitor.parse().ok()?))
}

pub(super) fn live_picker(label: &str) -> bool {
    label.starts_with("screen-picker-live-") && parse_label(label).is_some()
}

fn live_label(id: u64, index: usize) -> String {
    format!("{LABEL_PREFIX}live-{id}-{index}")
}

/// A selection as the picker page sees it: a rectangle in its CSS pixels, and
/// the size of the page's viewport in the same pixels.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CssSelection {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
}

/// The part of the frame (physical pixels) a selection covers. The scale is the
/// frame's pixels per viewport pixel, so it is the monitor's scale factor
/// (1.0, 1.25, 1.5...) when the window sits right, and still lands on what the
/// user saw when it does not. The rectangle is clamped to the frame. `None` when
/// the selection is under [`MIN_SIDE`] either way (after clamping) or not a
/// real rectangle.
pub fn selection_to_crop(sel: &CssSelection, frame_width: u32, frame_height: u32) -> Option<Rect> {
    let all = [
        sel.x,
        sel.y,
        sel.width,
        sel.height,
        sel.viewport_width,
        sel.viewport_height,
    ];
    if all.iter().any(|v| !v.is_finite()) || sel.viewport_width <= 0.0 || sel.viewport_height <= 0.0
    {
        return None;
    }
    if frame_width == 0 || frame_height == 0 {
        return None;
    }
    let x0 = sel.x.min(sel.x + sel.width).max(0.0);
    let x1 = sel.x.max(sel.x + sel.width).min(sel.viewport_width);
    let y0 = sel.y.min(sel.y + sel.height).max(0.0);
    let y1 = sel.y.max(sel.y + sel.height).min(sel.viewport_height);
    if x1 - x0 < MIN_SIDE || y1 - y0 < MIN_SIDE {
        return None;
    }
    let scale_x = frame_width as f64 / sel.viewport_width;
    let scale_y = frame_height as f64 / sel.viewport_height;
    let left = ((x0 * scale_x).round() as i64).clamp(0, frame_width as i64) as i32;
    let top = ((y0 * scale_y).round() as i64).clamp(0, frame_height as i64) as i32;
    let right = ((x1 * scale_x).round() as i64).clamp(0, frame_width as i64) as i32;
    let bottom = ((y1 * scale_y).round() as i64).clamp(0, frame_height as i64) as i32;
    (right > left && bottom > top).then_some(Rect {
        left,
        top,
        right,
        bottom,
    })
}

/// The pixels of `area` (inside the frame) as a frame of their own.
pub fn crop_frame(frame: &Frame, area: Rect) -> Frame {
    let width = area.width().max(0) as usize;
    let height = area.height().max(0) as usize;
    let stride = frame.width as usize * 4;
    let mut bgra = Vec::with_capacity(width * height * 4);
    for row in area.top as usize..area.top as usize + height {
        let start = row * stride + area.left as usize * 4;
        bgra.extend_from_slice(&frame.bgra[start..start + width * 4]);
    }
    Frame {
        width: width as u32,
        height: height as u32,
        bgra,
    }
}

/// What the picker page draws: 8 bytes (width and height, little-endian u32) and
/// the frame as RGBA. GDI leaves alpha at 0, so it is set to 255 here.
fn display_bytes(frame: &Frame) -> Vec<u8> {
    let mut out = vec![0u8; 8 + frame.bgra.len()];
    out[..4].copy_from_slice(&frame.width.to_le_bytes());
    out[4..8].copy_from_slice(&frame.height.to_le_bytes());
    for (src, dst) in frame
        .bgra
        .as_chunks::<4>()
        .0
        .iter()
        .zip(out[8..].as_chunks_mut::<4>().0.iter_mut())
    {
        *dst = [src[2], src[1], src[0], 255];
    }
    out
}

/// How a pick ended.
pub enum Outcome {
    Picked { frame: Option<Frame>, monitor: Rect, crop: Rect },
    Cancelled,
    Failed,
}

/// Whether a selection was taken.
#[derive(Debug, PartialEq, Eq)]
pub enum Submitted {
    Accepted,
    TooSmall,
    /// Not the open session, or it is over already.
    Stale,
}

struct Shot {
    rect: Rect,
    frame: Option<Frame>,
    ready: bool,
}

impl Shot {
    fn size(&self) -> (u32, u32) {
        self.frame.as_ref().map(|f| (f.width, f.height))
            .unwrap_or_else(|| (self.rect.width() as u32, self.rect.height() as u32))
    }
}

struct Session {
    id: u64,
    shots: Vec<Shot>,
    /// Index of the monitor the pointer was on when the capture started.
    pointer: usize,
    hint: String,
    tx: oneshot::Sender<Outcome>,
    /// When the capture was asked for (timings in the debug log).
    started: Instant,
}

/// What a picker page asks for first.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PickerInfo {
    pub hint: String,
    pub live: bool,
    pub width: u32,
    pub height: u32,
}

/// The one open picker (if any): the frames, the hint and where the answer goes.
/// Kept in `AppState`; holds no window handles, so the rules around it (one at
/// a time, cleared on every way out) are plain unit tests.
pub struct PickerSlot {
    // The mutex also serializes ownership changes during the pre-window phase.
    live: AtomicBool,
    cancel_requested: AtomicBool,
    next_id: AtomicU64,
    /// Id of the pick going on (0 when none): picker pages may wait for their session only while it is theirs.
    current: AtomicU64,
    session: Mutex<Option<Session>>,
    /// Woken on every change above (a session opening or ending, a cancel), for whoever waits on one.
    changed: Notify,
}

impl Default for PickerSlot {
    fn default() -> Self {
        Self::new()
    }
}

/// Held for the whole of a pick, from the grab to the last window closing.
/// Dropping it frees the slot and the frames.
pub struct PickerTurn<'a> {
    slot: &'a PickerSlot,
    started: Instant,
    /// The session id of this pick: the picker windows are labelled with it before the session opens.
    id: u64,
}

impl Drop for PickerTurn<'_> {
    fn drop(&mut self) {
        let mut session = self.slot.lock();
        *session = None;
        self.slot.current.store(0, Ordering::SeqCst);
        self.slot.live.store(false, Ordering::SeqCst);
        drop(session);
        self.slot.changed.notify_waiters();
    }
}

impl PickerSlot {
    pub fn new() -> Self {
        Self {
            live: AtomicBool::new(false),
            cancel_requested: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            current: AtomicU64::new(0),
            session: Mutex::new(None),
            changed: Notify::new(),
        }
    }

    /// Resolves once `check` holds, checked now and after every change of the slot.
    async fn until(&self, check: impl Fn() -> bool) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            // Registered before the check, so a change in between is not missed.
            changed.as_mut().enable();
            if check() {
                return;
            }
            changed.await;
        }
    }

    /// Resolves once pick `id` is cancelled while its screens are still being
    /// copied (or it is over).
    pub async fn cancelled(&self, id: u64) {
        self.until(|| self.cancel_requested.load(Ordering::SeqCst) || !self.is_current(id)).await
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Session>> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts a pick, unless one is going on already.
    pub fn begin(&self) -> Option<PickerTurn<'_>> {
        self.begin_picker(false)
    }

    fn begin_picker(&self, live: bool) -> Option<PickerTurn<'_>> {
        let _guard = self.lock();
        if self.current.load(Ordering::SeqCst) != 0 {
            return None;
        }
        self.live.store(live, Ordering::SeqCst);
        self.cancel_requested.store(false, Ordering::SeqCst);
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.current.store(id, Ordering::SeqCst);
        Some(PickerTurn {
            slot: self,
            started: Instant::now(),
            id,
        })
    }

    /// Opens the session for the grabbed monitors. `pointer` is the index of the
    /// monitor the pointer is on. A cancel that came in during the grab ends the
    /// session at once.
    pub fn open(
        &self,
        turn: &PickerTurn<'_>,
        shots: Vec<(Rect, Option<Frame>)>,
        pointer: usize,
        hint: &str,
    ) -> oneshot::Receiver<Outcome> {
        let id = turn.id;
        let (tx, rx) = oneshot::channel();
        let hint: String = hint.chars().take(MAX_HINT_CHARS).collect();
        let shots: Vec<Shot> = shots
            .into_iter()
            .map(|(rect, frame)| Shot {
                rect,
                frame,
                ready: false,
            })
            .collect();
        let pointer = pointer.min(shots.len().saturating_sub(1));
        let mut guard = self.lock();
        if self.cancel_requested.swap(false, Ordering::SeqCst) {
            let _ = tx.send(Outcome::Cancelled);
            return rx;
        }
        *guard = Some(Session {
            id,
            shots,
            pointer,
            hint,
            tx,
            started: turn.started,
        });
        self.changed.notify_waiters();
        rx
    }

    /// Whether `id` is the pick going on (its session may not be open yet: the grab is still running).
    pub fn is_current(&self, id: u64) -> bool {
        id != 0 && self.current.load(Ordering::SeqCst) == id
    }

    pub fn is_open(&self) -> bool {
        self.lock().is_some()
    }

    pub fn is_open_session(&self, id: u64) -> bool {
        self.lock().as_ref().is_some_and(|s| s.id == id)
    }

    /// Windows that belong to the open session, for focusing the existing picker.
    pub fn open_session_id(&self) -> Option<u64> {
        self.lock().as_ref().map(|s| s.id)
    }

    /// Rectangles of the monitors of session `id`, in window order.
    pub fn rects(&self, id: u64) -> Option<Vec<Rect>> {
        let guard = self.lock();
        let session = guard.as_ref().filter(|s| s.id == id)?;
        Some(session.shots.iter().map(|s| s.rect).collect())
    }

    pub fn info(&self, id: u64, monitor: usize) -> Option<PickerInfo> {
        let guard = self.lock();
        let session = guard.as_ref().filter(|s| s.id == id)?;
        let shot = session.shots.get(monitor)?;
        let (width, height) = shot.size();
        Some(PickerInfo {
            hint: session.hint.clone(),
            live: shot.frame.is_none(),
            width,
            height,
        })
    }

    pub fn display_frame(&self, id: u64, monitor: usize) -> Option<Vec<u8>> {
        let guard = self.lock();
        let session = guard.as_ref().filter(|s| s.id == id)?;
        session.shots.get(monitor)?.frame.as_ref().map(display_bytes)
    }

    /// The page of `monitor` has drawn its frame. Returns whether that is the
    /// window of the monitor the pointer was on (it takes the keyboard focus).
    pub fn mark_ready(&self, id: u64, monitor: usize) -> Option<bool> {
        let mut guard = self.lock();
        let session = guard.as_mut().filter(|s| s.id == id)?;
        let pointer = session.pointer;
        let shot = session.shots.get_mut(monitor)?;
        shot.ready = true;
        Some(monitor == pointer)
    }

    /// Time since the capture of session `id` was asked for.
    pub fn since_start(&self, id: u64) -> Option<Duration> {
        self.lock()
            .as_ref()
            .filter(|s| s.id == id)
            .map(|s| s.started.elapsed())
    }

    pub fn all_ready(&self, id: u64) -> bool {
        self.lock()
            .as_ref()
            .filter(|s| s.id == id)
            .is_some_and(|s| s.shots.iter().all(|shot| shot.ready))
    }

    /// Takes the selection `sel` made on `monitor`: crops the original frame
    /// and ends the session.
    pub fn submit(&self, id: u64, monitor: usize, sel: &CssSelection) -> Submitted {
        let mut guard = self.lock();
        let Some(session) = guard.as_ref().filter(|s| s.id == id) else {
            return Submitted::Stale;
        };
        let Some(shot) = session.shots.get(monitor) else {
            return Submitted::Stale;
        };
        let (width, height) = shot.size();
        let Some(area) = selection_to_crop(sel, width, height) else {
            return Submitted::TooSmall;
        };
        let cropped = shot.frame.as_ref().map(|frame| crop_frame(frame, area));
        let monitor = shot.rect;
        let session = guard.take().expect("checked above");
        drop(guard);
        self.changed.notify_waiters();
        let _ = session.tx.send(Outcome::Picked { frame: cropped, monitor, crop: area });
        Submitted::Accepted
    }

    /// Takes the whole of `monitor` and ends the session.
    pub fn submit_whole(&self, id: u64, monitor: usize) -> Submitted {
        let mut guard = self.lock();
        let Some(session) = guard.as_ref().filter(|s| s.id == id) else {
            return Submitted::Stale;
        };
        if monitor >= session.shots.len() {
            return Submitted::Stale;
        }
        let mut session = guard.take().expect("checked above");
        drop(guard);
        self.changed.notify_waiters();
        let shot = session.shots.swap_remove(monitor);
        let (width, height) = shot.size();
        let crop = Rect { left: 0, top: 0, right: width as i32, bottom: height as i32 };
        let _ = session.tx.send(Outcome::Picked { frame: shot.frame, monitor: shot.rect, crop });
        Submitted::Accepted
    }

    /// Cancels whatever pick is going on (also one still grabbing). Returns whether there was one.
    pub fn cancel(&self) -> bool {
        self.cancel_matching(false, None)
    }

    /// A gallery cleanup cannot cancel an Ask capture. A retiring picker page
    /// likewise cannot cancel a newer selection on another tab.
    fn cancel_matching(&self, live_only: bool, expected: Option<u64>) -> bool {
        let mut guard = self.lock();
        let id = self.current.load(Ordering::SeqCst);
        if id == 0 || expected.is_some_and(|old| old != id) || (live_only && !self.live.load(Ordering::SeqCst)) {
            return false;
        }
        if let Some(session) = guard.take() {
            let _ = session.tx.send(Outcome::Cancelled);
        } else {
            self.cancel_requested.store(true, Ordering::SeqCst);
        }
        drop(guard);
        self.changed.notify_waiters();
        true
    }

    /// Ends session `id` as failed (a page that never drew its frame).
    pub fn fail(&self, id: u64) {
        let mut guard = self.lock();
        if guard.as_ref().is_some_and(|s| s.id == id) {
            let session = guard.take().expect("checked above");
            drop(guard);
            self.changed.notify_waiters();
            let _ = session.tx.send(Outcome::Failed);
        }
    }

    /// Drops session `id` (and its frames) if it is still the open one.
    pub fn close(&self, id: u64) {
        let mut guard = self.lock();
        if guard.as_ref().is_some_and(|s| s.id == id) {
            *guard = None;
            drop(guard);
            self.changed.notify_waiters();
        }
    }
}

/// Waits for the answer, giving up (as a cancel) after `limit`.
pub async fn wait_for_outcome(rx: oneshot::Receiver<Outcome>, limit: Duration) -> Outcome {
    match tokio::time::timeout(limit, rx).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(_)) => Outcome::Cancelled,
        Err(_) => {
            log::debug!("screen picker: no answer after {limit:?}, cancelling");
            Outcome::Cancelled
        }
    }
}

/// What the user picked, as a frame; `None` when they cancelled (or a picker
/// was open already: it is brought to the front instead).
///
/// The windows are built hidden while the screens are being copied, so the
/// two slowest steps overlap: a hidden window is not in the copy. Their pages
/// wait for the session, which opens once the copy is done.
pub async fn pick_area(
    app: &AppHandle,
    slot: &PickerSlot,
    hint: String,
) -> Result<Option<Frame>, UserError> {
    Ok(pick_with_bounds(app, slot, hint, false).await?.and_then(|(frame, _, _)| frame))
}

/// The same picker for a reusable region. The crop is relative to the selected
/// monitor in physical pixels, including when the selection is the whole monitor.
pub(super) async fn pick_with_bounds(
    app: &AppHandle,
    slot: &PickerSlot,
    hint: String,
    live: bool,
) -> Result<Option<(Option<Frame>, Rect, Rect)>, UserError> {
    let Some(turn) = slot.begin_picker(live) else {
        focus_open_picker(app, slot);
        return Ok(None);
    };
    let id = turn.id;
    let started = turn.started;
    let layout_app = app.clone();
    // Also says a missing permission (macOS) before any window is built.
    let (rects, pointer) = tokio::task::spawn_blocking(move || screen_capture_commands::monitor_layout(&layout_app))
        .await
        .map_err(|e| {
            log::warn!("screen picker: layout thread failed: {e}");
            failed()
        })??;
    // A reusable Assist region needs only coordinates. Leave the desktop live:
    // no screenshot, window affinity changes or frozen full-screen replacement.
    let grabbing = async {
        if live {
            return Some(Ok(Ok(Vec::new())));
        }
        let windows = stealth_commands::window_handles(app);
        let grab_rects = rects.clone();
        let stop = Arc::new(GrabStop::default());
        let grab_stop = stop.clone();
        let grab = tokio::task::spawn_blocking(move || {
            screen_capture_commands::grab_without_nexq(&windows, &grab_rects, &grab_stop)
        });
        tokio::select! {
            grabbed = grab => Some(grabbed),
            () = slot.cancelled(id) => {
                stop.stop();
                None
            }
        }
    };
    let build = build_windows(app, id, &rects, live);
    let (grabbed, built) = tokio::join!(grabbing, build);
    let frames = match grabbed {
        Some(Ok(Ok(frames))) => frames,
        None => {
            log::debug!("screen picker: cancelled while the screens were being copied");
            destroy_windows(app, id, rects.len());
            return Ok(None);
        }
        Some(Ok(Err(e))) => {
            destroy_windows(app, id, rects.len());
            return Err(e);
        }
        Some(Err(e)) => {
            log::warn!("screen picker: grab thread failed: {e}");
            destroy_windows(app, id, rects.len());
            return Err(failed());
        }
    };
    if let Err(e) = built {
        log::warn!("screen picker: couldn't open the picker windows: {e}");
        destroy_windows(app, id, rects.len());
        return Err(failed());
    }
    if !live && frames.len() != rects.len() {
        destroy_windows(app, id, rects.len());
        return Err(failed());
    }
    let mut frames = frames.into_iter();
    let shots = rects.iter().map(|&rect| (rect, frames.next())).collect();
    let rx = slot.open(&turn, shots, pointer, &hint);
    let previous_focus = platform::foreground_window();

    if slot.is_open_session(id) {
        let watch = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(READY_TIMEOUT).await;
            let state = watch.state::<AppState>();
            if state.screen_picker.is_open_session(id) && !state.screen_picker.all_ready(id) {
                log::warn!("screen picker: a picker window never drew its frame");
                state.screen_picker.fail(id);
            }
        });
        log::debug!(
            "screen picker: session open {:?} after the request",
            started.elapsed()
        );
    }

    let outcome = wait_for_outcome(rx, PICK_TIMEOUT).await;
    slot.close(id);
    destroy_windows(app, id, rects.len());
    if !live {
        platform::restore_foreground(previous_focus);
    }
    drop(turn);
    match outcome {
        Outcome::Picked { frame, monitor, crop } => Ok(Some((frame, monitor, crop))),
        Outcome::Cancelled => Ok(None),
        Outcome::Failed => Err(failed()),
    }
}

/// Builds one hidden window per monitor, in parallel, each placed exactly on its monitor.
async fn build_windows(app: &AppHandle, id: u64, rects: &[Rect], live: bool) -> Result<(), String> {
    let mut jobs = Vec::with_capacity(rects.len());
    for (index, rect) in rects.iter().copied().enumerate() {
        let app = app.clone();
        jobs.push(tauri::async_runtime::spawn_blocking(move || {
            #[cfg(windows)]
            return build_window(&app, id, index, rect, live);
            #[cfg(not(windows))]
            {
                let _ = live;
                build_window(&app, id, index, rect)
            }
        }));
    }
    let mut first_error = None;
    for job in jobs {
        match job.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => first_error = first_error.or(Some(e)),
            Err(e) => first_error = first_error.or(Some(e.to_string())),
        }
    }
    first_error.map_or(Ok(()), Err)
}

#[cfg(windows)]
fn build_window(app: &AppHandle, id: u64, index: usize, rect: Rect, live: bool) -> Result<(), String> {
    use tauri::{PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

    let label = if live { live_label(id, index) } else { picker_label(id, index) };
    // The page is a small entry of its own (picker.html), not the app: it
    // loads in a fraction of the time.
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("picker.html".into()))
        .title("LasX")
        .decorations(false)
        .resizable(false)
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .maximizable(false)
        .minimizable(false)
        .focused(false)
        .focusable(!live)
        .visible(false)
        .transparent(live)
        .background_color(if live { tauri::window::Color(0, 0, 0, 0) } else { tauri::window::Color(8, 8, 10, 255) })
        .build()
        .map_err(|e| e.to_string())?;
    let size = PhysicalSize::new(rect.width().max(1) as u32, rect.height().max(1) as u32);
    let position = PhysicalPosition::new(rect.left, rect.top);
    // Windows rescales a window that moves to a monitor of another DPI, which
    // can undo the size set before the move: place, size, check, up to 4 times.
    for _ in 0..4 {
        window.set_position(position).map_err(|e| e.to_string())?;
        window.set_size(size).map_err(|e| e.to_string())?;
        let placed = window.outer_position().map_err(|e| e.to_string())?;
        let sized = window.inner_size().map_err(|e| e.to_string())?;
        if placed == position && sized == size {
            return Ok(());
        }
    }
    if live { return Err("area picker could not be placed accurately".into()); }
    log::warn!("screen picker: window {index} did not settle on its monitor");
    Ok(())
}

/// Linux: full screen on its monitor. Wayland doesn't let an app place a window,
/// so it is put there as the monitor's full-screen window (GTK's monitor
/// numbers are the order Tauri lists the monitors in, which `rect` came from).
#[cfg(target_os = "linux")]
fn build_window(app: &AppHandle, id: u64, index: usize, rect: Rect) -> Result<(), String> {
    use tauri::{PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

    let label = picker_label(id, index);
    // Resizable: a fixed size makes some window managers refuse full screen.
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("picker.html".into()))
        .title("LasX")
        .decorations(false)
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .visible(false)
        .background_color(tauri::window::Color(8, 8, 10, 255))
        .build()
        .map_err(|e| e.to_string())?;
    // X11 honors these; Wayland ignores them and full screen does the rest.
    let _ = window.set_position(PhysicalPosition::new(rect.left, rect.top));
    let _ = window.set_size(PhysicalSize::new(rect.width().max(1) as u32, rect.height().max(1) as u32));
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            use gtk::prelude::GtkWindowExt;
            match target.gtk_window() {
                Ok(gtk_window) => match gtk_window.screen() {
                    Some(screen) => gtk_window.fullscreen_on_monitor(&screen, index as i32),
                    None => gtk_window.fullscreen(),
                },
                Err(e) => log::warn!("screen picker: no GTK window for {index}: {e}"),
            }
        })
        .map_err(|e| e.to_string())
}

/// macOS: the window covers its display (points), above the menu bar and the Dock.
#[cfg(target_os = "macos")]
fn build_window(app: &AppHandle, id: u64, index: usize, rect: Rect) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize, WebviewUrl, WebviewWindowBuilder};

    let label = picker_label(id, index);
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("picker.html".into()))
        .title("LasX")
        .decorations(false)
        .resizable(false)
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .visible(false)
        .background_color(tauri::window::Color(8, 8, 10, 255))
        .build()
        .map_err(|e| e.to_string())?;
    // Above the menu bar first, so AppKit doesn't keep the window under it.
    // Then the size (AppKit keeps the bottom-left corner when it resizes),
    // then the top-left corner: the window ends up exactly on the display.
    platform::cover_menu_bar(&window);
    window
        .set_size(LogicalSize::new(rect.width().max(1) as f64, rect.height().max(1) as f64))
        .map_err(|e| e.to_string())?;
    window
        .set_position(LogicalPosition::new(rect.left as f64, rect.top as f64))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn build_window(_app: &AppHandle, _id: u64, _index: usize, _rect: Rect) -> Result<(), String> {
    Err("the area picker isn't available here".to_string())
}

fn destroy_windows(app: &AppHandle, id: u64, count: usize) {
    for index in 0..count {
        if let Some(window) = app.get_webview_window(&picker_label(id, index))
            .or_else(|| app.get_webview_window(&live_label(id, index))) {
            let _ = window.destroy();
        }
    }
}

/// A capture asked while a picker is open: bring the open one forward.
fn focus_open_picker(app: &AppHandle, slot: &PickerSlot) {
    let Some(id) = slot.open_session_id() else {
        return;
    };
    let Some(rects) = slot.rects(id) else { return };
    let focus = screen_capture_commands::pointer_monitor(app, &rects).unwrap_or(0);
    if let Some(window) = app.get_webview_window(&picker_label(id, focus))
        .or_else(|| app.get_webview_window(&live_label(id, focus))) {
        let _ = window.set_focus();
    }
}

/// The picker window a command came from: `(session, monitor)`.
fn picker_window(window: &Window) -> Result<(u64, usize), UserError> {
    parse_label(window.label())
        .ok_or_else(|| UserError::internal(format!("'{}' is not a picker window", window.label())))
}

/// Cancels the pick that is going on, if any. The picker pages call it (Esc,
/// right click); so does the overlay (its Ask closed, the meeting ended).
#[command]
pub async fn screen_picker_cancel(
    window: Window,
    state: State<'_, AppState>,
    assist_only: Option<bool>,
) -> Result<(), UserError> {
    let picker = parse_label(window.label());
    if window.label() != "overlay" && picker.is_none() {
        return Err(UserError::internal(format!(
            "'{}' may not cancel the picker",
            window.label()
        )));
    }
    state.screen_picker.cancel_matching(assist_only.unwrap_or(false), picker.map(|(id, _)| id));
    Ok(())
}

/// A picker page can ask before the screens are copied (its window is built
/// meanwhile): this waits for its session, as long as the pick is still its own.
async fn when_open<T>(
    slot: &PickerSlot,
    id: u64,
    read: impl Fn() -> Option<T>,
) -> Result<T, UserError> {
    // The screens can take a while to copy: the desktop may first ask the
    // person whether NexQ may record the screen. The pick being current is
    // what counts (a failed or cancelled one ends it); the time limit only
    // stops a page that outlives every pick.
    let opened = async {
        loop {
            let changed = slot.changed.notified();
            tokio::pin!(changed);
            // Registered before the checks, so a session opening in between is not missed.
            changed.as_mut().enable();
            if let Some(value) = read() {
                return Ok(value);
            }
            if !slot.is_current(id) {
                return Err(UserError::busy());
            }
            changed.await;
        }
    };
    tokio::time::timeout(PICK_TIMEOUT, opened).await.unwrap_or_else(|_| Err(UserError::busy()))
}

/// The hint line and the frame size, for a picker page.
#[command]
pub async fn screen_picker_info(
    window: Window,
    state: State<'_, AppState>,
) -> Result<PickerInfo, UserError> {
    let (id, monitor) = picker_window(&window)?;
    let info = when_open(&state.screen_picker, id, || {
        state.screen_picker.info(id, monitor)
    })
    .await?;
    Ok(info)
}

/// The frozen frame of this window's monitor: width, height, then RGBA.
#[command]
pub async fn screen_picker_frame(
    window: Window,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, UserError> {
    let (id, monitor) = picker_window(&window)?;
    let bytes = when_open(&state.screen_picker, id, || {
        state.screen_picker.display_frame(id, monitor)
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// The page has drawn its frame: show the window (and focus the one on the
/// monitor with the pointer, so Esc and Enter work at once).
#[command]
pub async fn screen_picker_ready(
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), UserError> {
    let (id, monitor) = picker_window(&window)?;
    #[cfg(windows)]
    if live_picker(window.label()) {
        let hwnd = window.hwnd().map_err(UserError::internal)?;
        if super::assist_capture::protect(windows::Win32::Foundation::HWND(hwnd.0)).is_err() {
            state.screen_picker.fail(id);
            return Err(failed());
        }
    }
    let Some(focus) = state.screen_picker.mark_ready(id, monitor) else {
        return Ok(());
    };
    #[cfg(windows)]
    if live_picker(window.label()) {
        // Show the selection just below the gallery without taking keyboard focus.
        // A click on a tab or Cancel must go to the overlay, even when unpinned.
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_SHOWWINDOW,
        };
        let Some(overlay) = window.app_handle().get_webview_window("overlay") else {
            state.screen_picker.cancel_matching(true, Some(id));
            return Ok(());
        };
        let hwnd = HWND(window.hwnd().map_err(UserError::internal)?.0);
        let above = HWND(overlay.hwnd().map_err(UserError::internal)?.0);
        let flags = SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER;
        // SAFETY: both handles belong to these Tauri windows. No geometry changes.
        if unsafe { SetWindowPos(hwnd, Some(above), 0, 0, 0, 0, flags) }.is_err() {
            state.screen_picker.fail(id);
            return Err(failed());
        }
        return Ok(());
    }
    window.show().map_err(UserError::internal)?;
    if let Some(took) = state.screen_picker.since_start(id) {
        log::debug!("screen picker: window {monitor} on screen {took:?} after the request");
    }
    if focus {
        // macOS: the window is at the screen saver level already (above the
        // menu bar and the Dock); tao's always-on-top would put it back at the
        // floating level, under them.
        #[cfg(not(target_os = "macos"))]
        let _ = window.set_always_on_top(true);
        let _ = window.set_focus();
    }
    Ok(())
}

/// The user let go of a rectangle. `false` when it was too small (the picker stays open).
#[command]
pub async fn screen_picker_submit(
    window: Window,
    state: State<'_, AppState>,
    selection: CssSelection,
) -> Result<bool, UserError> {
    let (id, monitor) = picker_window(&window)?;
    Ok(state.screen_picker.submit(id, monitor, &selection) == Submitted::Accepted)
}

/// Enter: the whole monitor the pointer is on.
#[command]
pub async fn screen_picker_whole(
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), UserError> {
    let (id, monitor) = if window.label() == "overlay" {
        // For live Assist, Enter comes from the focused Area tab. A frozen
        // capture can only be submitted by its own picker window.
        let guard = state.screen_picker.lock();
        let Some(session) = guard.as_ref().filter(|_| state.screen_picker.live.load(Ordering::SeqCst)) else {
            return Ok(());
        };
        (session.id, session.pointer)
    } else {
        picker_window(&window)?
    };
    let target = state
        .screen_picker
        .rects(id)
        .and_then(|rects| screen_capture_commands::pointer_monitor(window.app_handle(), &rects))
        .unwrap_or(monitor);
    state.screen_picker.submit_whole(id, target);
    Ok(())
}

#[cfg(windows)]
mod platform {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, IsWindow, SetForegroundWindow,
    };

    /// The window that has the keyboard now (0 when none).
    pub fn foreground_window() -> isize {
        // SAFETY: plain query.
        unsafe { GetForegroundWindow() }.0 as isize
    }

    /// Gives the keyboard back to the window that had it before the picker,
    /// if it is still there. Windows may refuse; then it picks its own.
    pub fn restore_foreground(hwnd: isize) {
        if hwnd == 0 {
            return;
        }
        let hwnd = HWND(hwnd as *mut _);
        // SAFETY: both calls tolerate a stale handle.
        unsafe {
            if IsWindow(Some(hwnd)).as_bool() {
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }
}

/// macOS: the app that had the keyboard is given it back after the pick
/// (identified by its process), and the picker covers the menu bar.
#[cfg(target_os = "macos")]
mod platform {
    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject};

    /// The process of the app in front now (0 when none). The autoreleased
    /// objects AppKit hands back are released here, not left on a Tokio thread.
    pub fn foreground_window() -> isize {
        // SAFETY: plain AppKit queries; NSWorkspace is thread safe for these.
        autoreleasepool(|_| unsafe {
            let Some(class) = AnyClass::get(c"NSWorkspace") else { return 0 };
            let workspace: *mut AnyObject = msg_send![class, sharedWorkspace];
            if workspace.is_null() {
                return 0;
            }
            let app: *mut AnyObject = msg_send![workspace, frontmostApplication];
            if app.is_null() {
                return 0;
            }
            let pid: i32 = msg_send![app, processIdentifier];
            if pid == std::process::id() as i32 { 0 } else { pid as isize }
        })
    }

    /// Brings the app with this process back to the front, if it still runs.
    pub fn restore_foreground(pid: isize) {
        if pid <= 0 {
            return;
        }
        // SAFETY: the class method returns nil for a process that is gone.
        autoreleasepool(|_| unsafe {
            let Some(class) = AnyClass::get(c"NSRunningApplication") else { return };
            let app: *mut AnyObject = msg_send![class, runningApplicationWithProcessIdentifier: pid as i32];
            if !app.is_null() {
                // NSApplicationActivateIgnoringOtherApps (deprecated but still honored).
                let _: bool = msg_send![app, activateWithOptions: 1usize << 1];
            }
        })
    }

    /// Puts the picker above the menu bar and the Dock, on every Space.
    pub fn cover_menu_bar<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
        crate::commands::stealth_commands::float_over_full_screen(&window.as_ref().window());
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(ptr) = target.ns_window() {
                if !ptr.is_null() {
                    // NSScreenSaverWindowLevel: above the menu bar (24) and the Dock (20).
                    // SAFETY: the live NSWindow of this Tauri window, on the main thread.
                    unsafe {
                        let ns_window = &*(ptr as *const AnyObject);
                        let _: () = msg_send![ns_window, setLevel: 1000isize];
                    }
                }
            }
        });
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    pub fn foreground_window() -> isize {
        0
    }
    pub fn restore_foreground(_hwnd: isize) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sel(
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        viewport_width: f64,
        viewport_height: f64,
    ) -> CssSelection {
        CssSelection {
            x,
            y,
            width,
            height,
            viewport_width,
            viewport_height,
        }
    }

    const fn r(left: i32, top: i32, right: i32, bottom: i32) -> Rect {
        Rect {
            left,
            top,
            right,
            bottom,
        }
    }

    /// A frame whose pixel (x, y) is [x % 251, y % 251, 7, 0].
    fn gradient(width: u32, height: u32) -> Frame {
        let mut bgra = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                bgra.extend_from_slice(&[(x % 251) as u8, (y % 251) as u8, 7, 0]);
            }
        }
        Frame {
            width,
            height,
            bgra,
        }
    }

    fn open_session(
        slot: &PickerSlot,
        turn: &PickerTurn<'_>,
        shots: Vec<(Rect, Frame)>,
        pointer: usize,
        hint: &str,
    ) -> (u64, oneshot::Receiver<Outcome>) {
        let rx = slot.open(turn, shots.into_iter().map(|(r, f)| (r, Some(f))).collect(), pointer, hint);
        (turn.id, rx)
    }

    fn two_monitors() -> Vec<(Rect, Frame)> {
        vec![
            (r(0, 0, 100, 50), gradient(100, 50)),
            (r(100, 0, 140, 30), gradient(40, 30)),
        ]
    }

    #[test]
    fn maps_css_pixels_to_the_frame_at_100_percent() {
        let area = selection_to_crop(&sel(10.0, 20.0, 30.0, 40.0, 200.0, 100.0), 200, 100).unwrap();
        assert_eq!(area, r(10, 20, 40, 60));
    }

    #[test]
    fn maps_css_pixels_to_the_frame_at_125_percent() {
        // 5120x1440 at 125%: the page is 4096x1152 CSS pixels.
        let area =
            selection_to_crop(&sel(100.0, 80.0, 400.0, 200.0, 4096.0, 1152.0), 5120, 1440).unwrap();
        assert_eq!(area, r(125, 100, 625, 350));
        assert_eq!((area.width(), area.height()), (500, 250));
    }

    #[test]
    fn maps_css_pixels_to_the_frame_at_150_percent() {
        // 3840x2160 at 150%: the page is 2560x1440 CSS pixels.
        let area =
            selection_to_crop(&sel(10.0, 10.0, 100.0, 50.0, 2560.0, 1440.0), 3840, 2160).unwrap();
        assert_eq!(area, r(15, 15, 165, 90));
    }

    #[test]
    fn rounds_to_whole_pixels_on_odd_scales() {
        // 1366 px at 125%: 1092.8 CSS pixels wide, so the scale is not a clean 1.25.
        let area =
            selection_to_crop(&sel(11.0, 11.0, 100.0, 100.0, 1092.8, 614.4), 1366, 768).unwrap();
        assert!(area.left >= 0 && area.right <= 1366 && area.bottom <= 768);
        assert!((area.width() - 125).abs() <= 1, "{area:?}");
    }

    #[test]
    fn clamps_a_selection_that_runs_off_the_monitor() {
        let area =
            selection_to_crop(&sel(-30.0, -5.0, 400.0, 400.0, 200.0, 100.0), 250, 125).unwrap();
        assert_eq!(area, r(0, 0, 250, 125));
        // Clipped to the 10 x 10 that is on screen: still big enough.
        let area = selection_to_crop(&sel(190.0, 90.0, 50.0, 50.0, 200.0, 100.0), 200, 100);
        assert_eq!(area, Some(r(190, 90, 200, 100)));
        // Clipped to 5 px: too small.
        assert_eq!(
            selection_to_crop(&sel(195.0, 50.0, 50.0, 50.0, 200.0, 100.0), 200, 100),
            None
        );
    }

    #[test]
    fn a_selection_dragged_backwards_is_the_same_rectangle() {
        let forward = selection_to_crop(&sel(10.0, 20.0, 30.0, 40.0, 200.0, 100.0), 200, 100);
        let backward = selection_to_crop(&sel(40.0, 60.0, -30.0, -40.0, 200.0, 100.0), 200, 100);
        assert_eq!(forward, backward);
    }

    #[test]
    fn tiny_or_broken_selections_are_rejected() {
        let ok = sel(10.0, 10.0, 8.0, 8.0, 200.0, 100.0);
        assert!(selection_to_crop(&ok, 200, 100).is_some());
        assert_eq!(
            selection_to_crop(&sel(10.0, 10.0, 7.9, 40.0, 200.0, 100.0), 200, 100),
            None
        );
        assert_eq!(
            selection_to_crop(&sel(10.0, 10.0, 40.0, 7.0, 200.0, 100.0), 200, 100),
            None
        );
        assert_eq!(
            selection_to_crop(&sel(10.0, 10.0, 0.0, 0.0, 200.0, 100.0), 200, 100),
            None
        );
        assert_eq!(
            selection_to_crop(&sel(f64::NAN, 10.0, 40.0, 40.0, 200.0, 100.0), 200, 100),
            None
        );
        assert_eq!(
            selection_to_crop(&sel(10.0, 10.0, 40.0, 40.0, 0.0, 100.0), 200, 100),
            None
        );
        assert_eq!(
            selection_to_crop(&sel(10.0, 10.0, 40.0, 40.0, 200.0, 100.0), 0, 0),
            None
        );
    }

    #[test]
    fn crops_the_right_pixels_out_of_the_full_resolution_frame() {
        let frame = gradient(60, 40);
        let cropped = crop_frame(&frame, r(10, 5, 30, 25));
        assert_eq!((cropped.width, cropped.height), (20, 20));
        assert_eq!(cropped.bgra.len(), 20 * 20 * 4);
        assert_eq!(&cropped.bgra[..4], &[10, 5, 7, 0]);
        // Last pixel is (29, 24).
        assert_eq!(&cropped.bgra[cropped.bgra.len() - 4..], &[29, 24, 7, 0]);
    }

    #[test]
    fn the_display_frame_has_a_header_and_opaque_rgba() {
        let bytes = display_bytes(&Frame {
            width: 2,
            height: 1,
            bgra: vec![10, 20, 30, 0, 1, 2, 3, 0],
        });
        assert_eq!(&bytes[..4], &2u32.to_le_bytes());
        assert_eq!(&bytes[4..8], &1u32.to_le_bytes());
        assert_eq!(&bytes[8..], &[30, 20, 10, 255, 3, 2, 1, 255]);
    }

    #[test]
    fn picker_labels_round_trip_and_nothing_else_parses() {
        assert_eq!(picker_label(12, 3), "screen-picker-12-3");
        assert_eq!(parse_label("screen-picker-12-3"), Some((12, 3)));
        for label in [
            "overlay",
            "launcher",
            "screen-picker-",
            "screen-picker-x-1",
            "screen-picker-1",
            "screen-picker-1-y",
            "meeting-prompt",
        ] {
            assert_eq!(parse_label(label), None, "{label}");
        }
    }

    #[test]
    fn only_one_pick_at_a_time_and_the_slot_frees_up() {
        let slot = PickerSlot::new();
        let turn = slot.begin().expect("first pick");
        assert!(
            slot.begin().is_none(),
            "a second pick while the first is going on"
        );
        drop(turn);
        assert!(slot.begin().is_some(), "the slot is free again");
    }

    #[test]
    fn leaving_assist_cancels_only_the_live_picker_including_during_startup() {
        let slot = PickerSlot::new();
        let rect = r(0, 0, 500, 500);
        let first = slot.begin_picker(true).unwrap();
        let old_id = first.id;
        assert!(slot.cancel_matching(true, None));
        let mut rx = slot.open(&first, vec![(rect, None)], 0, "hint");
        assert!(matches!(rx.try_recv(), Ok(Outcome::Cancelled)));
        drop(first);

        let ask = slot.begin().unwrap();
        assert!(!slot.cancel_matching(true, None));
        assert!(!slot.cancel_matching(false, Some(old_id)));
        let _rx = slot.open(&ask, vec![(rect, None)], 0, "hint");
        assert!(slot.is_open_session(ask.id));
        assert!(!slot.cancel_matching(true, None));
        drop(ask);

        let next = slot.begin_picker(true).unwrap();
        let mut rx = slot.open(&next, vec![(rect, None)], 0, "hint");
        assert!(slot.cancel_matching(true, None));
        assert!(matches!(rx.try_recv(), Ok(Outcome::Cancelled)));
        assert!(!slot.is_open());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "opens the protected selection overlay on each attached Windows display, requires embedded assets"]
    fn live_assist_picker_webviews() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindow, GetWindowDisplayAffinity, GW_HWNDPREV, IsWindowVisible, WDA_EXCLUDEFROMCAPTURE,
        };
        let mut context = tauri::generate_context!();
        context.config_mut().app.windows.clear();
        context.config_mut().identifier = "com.nexq.test.area".to_owned();
        let app = tauri::Builder::default().any_thread()
            .manage(AppState::new())
            .on_page_load(|view, _| stealth_commands::apply_to_new_window(&view.window()))
            .invoke_handler(tauri::generate_handler![
                screen_picker_info, screen_picker_frame, screen_picker_ready,
                screen_picker_submit, screen_picker_cancel, screen_picker_whole
            ])
            .setup(|app| {
                // A non-activating stand-in for the open gallery. Do not load the meeting UI.
                let overlay = tauri::WebviewWindowBuilder::new(
                    app, "overlay", tauri::WebviewUrl::External("about:blank".parse().unwrap()),
                )
                .visible(false).focused(false).always_on_top(true).skip_taskbar(true).build()?;
                let above = overlay.hwnd()?.0 as isize;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = handle.state::<AppState>();
                    let slot = &state.screen_picker;
                    let pick = pick_with_bounds(&handle, slot, "LasX · Проверка выделения".into(), true);
                    let inspect = async {
                        for _ in 0..200 {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            let Some(id) = slot.open_session_id() else { continue };
                            if !slot.all_ready(id) { continue; }
                            let Some(rects) = slot.rects(id) else { return false };
                            // mark_ready precedes the final native placement.
                            if !rects.iter().enumerate().all(|(index, _)| {
                                handle.get_webview_window(&live_label(id, index))
                                    .and_then(|w| w.hwnd().ok())
                                    .is_some_and(|hwnd| unsafe { IsWindowVisible(HWND(hwnd.0)) }.as_bool())
                            }) { continue; }
                            for index in 0..rects.len() {
                                let Some(view) = handle.get_webview_window(&live_label(id, index)) else { return false };
                                let Ok(hwnd) = view.hwnd() else { return false };
                                let mut prev = HWND(hwnd.0);
                                for _ in 0..=rects.len() {
                                    let Ok(next) = (unsafe { GetWindow(prev, GW_HWNDPREV) }) else { return false };
                                    prev = next;
                                    if prev.0 as isize == above { break; }
                                }
                                if prev.0 as isize != above { return false; }
                                let mut affinity = 0;
                                if unsafe { GetWindowDisplayAffinity(HWND(hwnd.0), &mut affinity) }.is_err()
                                    || affinity != WDA_EXCLUDEFROMCAPTURE.0 || slot.display_frame(id, index).is_some() {
                                    return false;
                                }
                            }
                            eprintln!("Protected live picker on {} monitor(s)", rects.len());
                            return slot.submit(id, 0, &sel(10., 10., 50., 50., 500., 500.)) == Submitted::Accepted;
                        }
                        false
                    };
                    let result = tokio::time::timeout(Duration::from_secs(12), async { tokio::join!(pick, inspect) }).await;
                    let passed = matches!(result, Ok((Ok(Some((None, _, _))), true)));
                    handle.exit(if passed { 0 } else { 1 });
                });
                Ok(())
            })
            .build(context).unwrap();
        let code = app.run_return(|_, event| {
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
                api.prevent_exit();
            }
        });
        assert_eq!(code, 0);
    }

    #[test]
    fn a_live_region_returns_only_bounds_and_never_serves_desktop_pixels() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let id = turn.id;
        let rect = r(-100, -20, 0, 30);
        assert_eq!(parse_label(&live_label(id, 0)), Some((id, 0)));
        assert!(live_picker(&live_label(id, 0)));
        assert!(!live_picker(&picker_label(id, 0)));
        let mut rx = slot.open(&turn, vec![(rect, None)], 0, "hint");
        assert!(slot.info(id, 0).unwrap().live);
        assert!(slot.display_frame(id, 0).is_none());
        assert_eq!(slot.submit(id, 0, &sel(10., 5., 20., 10., 50., 25.)), Submitted::Accepted);
        let Ok(Outcome::Picked { frame: None, monitor, crop }) = rx.try_recv() else {
            panic!("expected geometry only")
        };
        assert_eq!(monitor, rect);
        assert_eq!(crop, r(20, 10, 60, 30));
    }

    #[test]
    fn a_whole_monitor_pick_hands_over_the_original_frame() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, mut rx) = open_session(&slot, &turn, two_monitors(), 1, "hint");
        assert!(slot.is_open());
        assert_eq!(slot.submit_whole(id, 1), Submitted::Accepted);
        let Ok(Outcome::Picked { frame: Some(frame), monitor, crop }) = rx.try_recv() else {
            panic!("expected a picked frame")
        };
        assert_eq!((frame.width, frame.height), (40, 30));
        assert_eq!(monitor, two_monitors()[1].0);
        assert_eq!(crop, Rect { left: 0, top: 0, right: 40, bottom: 30 });
        assert!(!slot.is_open(), "the frames are gone once picked");
        assert_eq!(slot.submit_whole(id, 1), Submitted::Stale);
    }

    #[test]
    fn a_selection_is_cropped_from_the_stored_frame() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, mut rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        // Monitor 0 is 100x50 px shown at 200% (a 50x25 page).
        assert_eq!(
            slot.submit(id, 0, &sel(10.0, 5.0, 20.0, 10.0, 50.0, 25.0)),
            Submitted::Accepted
        );
        let Ok(Outcome::Picked { frame: Some(frame), monitor, crop }) = rx.try_recv() else {
            panic!("expected a picked frame")
        };
        assert_eq!((frame.width, frame.height), (40, 20));
        assert_eq!(&frame.bgra[..4], &[20, 10, 7, 0]);
        assert_eq!(monitor, two_monitors()[0].0);
        assert_eq!(crop, Rect { left: 20, top: 10, right: 60, bottom: 30 });
    }

    #[test]
    fn a_tiny_drag_keeps_the_picker_open() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, mut rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        assert_eq!(
            slot.submit(id, 0, &sel(10.0, 5.0, 3.0, 3.0, 100.0, 50.0)),
            Submitted::TooSmall
        );
        assert!(slot.is_open());
        assert!(rx.try_recv().is_err(), "nothing was sent");
    }

    #[test]
    fn a_stale_session_or_unknown_monitor_is_ignored() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, _rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        let whole = sel(0.0, 0.0, 100.0, 50.0, 100.0, 50.0);
        assert_eq!(slot.submit(id + 1, 0, &whole), Submitted::Stale);
        assert_eq!(slot.submit(id, 5, &whole), Submitted::Stale);
        assert_eq!(slot.submit_whole(id + 1, 0), Submitted::Stale);
        assert!(slot.info(id + 1, 0).is_none());
        assert!(slot.display_frame(id, 9).is_none());
        assert!(slot.is_open(), "none of that closed the session");
    }

    #[test]
    fn cancel_ends_the_session_and_frees_the_frames() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, mut rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        assert!(slot.cancel());
        assert!(matches!(rx.try_recv(), Ok(Outcome::Cancelled)));
        assert!(!slot.is_open());
        assert!(slot.info(id, 0).is_none() && slot.display_frame(id, 0).is_none());
        drop(turn);
        assert!(!slot.cancel(), "nothing left to cancel once the turn ends");
    }

    #[test]
    fn a_cancel_during_the_grab_ends_the_session_as_it_opens() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        assert!(
            slot.cancel(),
            "a pick is going on, even before its session exists"
        );
        let (_, mut rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        assert!(matches!(rx.try_recv(), Ok(Outcome::Cancelled)));
        assert!(!slot.is_open());
    }

    #[test]
    fn a_cancel_with_nothing_going_on_does_not_cancel_the_next_pick() {
        let slot = PickerSlot::new();
        assert!(!slot.cancel());
        let turn = slot.begin().unwrap();
        let (_, mut rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        assert!(rx.try_recv().is_err());
        assert!(slot.is_open());
    }

    #[test]
    fn closing_clears_the_session_and_ending_the_turn_clears_everything() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, _rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        slot.close(id + 1);
        assert!(slot.is_open(), "another session's close is ignored");
        slot.close(id);
        assert!(!slot.is_open());
        let (id_again, _rx2) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        assert_eq!(
            id_again, id,
            "a pick keeps its id: its windows are labelled with it before the session opens"
        );
        drop(turn);
        assert!(!slot.is_open(), "dropping the turn clears the frames");
        assert!(!slot.is_current(id), "and nothing is current any more");
        let next = slot.begin().unwrap();
        assert!(next.id > id, "session ids never repeat");
        assert!(slot.is_current(next.id) && !slot.is_current(0));
    }

    #[test]
    fn the_hint_is_cut_to_a_sensible_length_and_monitors_are_found_by_index() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let long = "x".repeat(5_000);
        let (id, _rx) = open_session(&slot, &turn, two_monitors(), 7, &long);
        let info = slot.info(id, 1).unwrap();
        assert_eq!(info.hint.chars().count(), MAX_HINT_CHARS);
        assert_eq!((info.width, info.height), (40, 30));
        assert_eq!(
            slot.rects(id).unwrap(),
            vec![r(0, 0, 100, 50), r(100, 0, 140, 30)]
        );
        // A pointer index past the end is clamped to the last monitor: that one takes the focus.
        assert_eq!(slot.mark_ready(id, 1), Some(true));
        assert_eq!(slot.mark_ready(id, 0), Some(false));
        assert!(slot.all_ready(id));
        assert_eq!(slot.mark_ready(id + 1, 0), None);
    }

    #[test]
    fn ready_needs_every_window() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, _rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        assert!(!slot.all_ready(id));
        slot.mark_ready(id, 0);
        assert!(!slot.all_ready(id));
        slot.mark_ready(id, 1);
        assert!(slot.all_ready(id));
    }

    #[test]
    fn a_page_that_never_draws_fails_the_pick() {
        let slot = PickerSlot::new();
        let turn = slot.begin().unwrap();
        let (id, mut rx) = open_session(&slot, &turn, two_monitors(), 0, "hint");
        slot.fail(id);
        assert!(matches!(rx.try_recv(), Ok(Outcome::Failed)));
        assert!(!slot.is_open());
    }

    #[tokio::test]
    async fn waiting_gives_up_as_a_cancel_after_the_limit() {
        let (tx, rx) = oneshot::channel::<Outcome>();
        let outcome = wait_for_outcome(rx, Duration::from_millis(20)).await;
        assert!(matches!(outcome, Outcome::Cancelled));
        drop(tx);
        let (tx, rx) = oneshot::channel::<Outcome>();
        drop(tx);
        assert!(
            matches!(
                wait_for_outcome(rx, Duration::from_secs(5)).await,
                Outcome::Cancelled
            ),
            "a dropped sender is a cancel"
        );
        let (tx, rx) = oneshot::channel::<Outcome>();
        tx.send(Outcome::Failed).ok();
        assert!(matches!(
            wait_for_outcome(rx, Duration::from_secs(5)).await,
            Outcome::Failed
        ));
    }

    /// Release timing of the picker's own work on this PC's monitors: the grab,
    /// the display copy sent to the page, and a crop. Nothing is shown or saved.
    /// `cargo test --release --lib -- --ignored picker_timing --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore = "reads the screen"]
    fn picker_timing() {
        for run in 1..=3 {
            let t = Instant::now();
            let (rects, _) = screen_capture_commands::windows_layout_for_tests().expect("monitors");
            let frames = screen_capture_commands::grab_without_nexq(&[], &rects, &GrabStop::default()).expect("grab");
            let grab = t.elapsed();
            for (i, (rect, frame)) in rects.iter().zip(frames.iter()).enumerate() {
                let t = Instant::now();
                let bytes = std::hint::black_box(display_bytes(std::hint::black_box(frame)));
                let convert = t.elapsed();
                let t = Instant::now();
                let area = Rect {
                    left: 100,
                    top: 100,
                    right: 725,
                    bottom: 475,
                };
                let cropped = crop_frame(frame, area);
                let crop = t.elapsed();
                println!(
                    "run {run} monitor {i} {}x{} at ({},{}): display copy {convert:?} ({} MB), crop {crop:?} ({}x{})",
                    frame.width,
                    frame.height,
                    rect.left,
                    rect.top,
                    bytes.len() / 1_000_000,
                    cropped.width,
                    cropped.height
                );
            }
            println!("run {run}: grab of {} monitors {grab:?}", rects.len());
        }
    }
}
