//! Physical monitor-relative pixels. The same layout determines hit testing,
//! the Win32 window region, the painted controls and the crop that we commit.
use super::{screen, Rect};
use windows::Win32::Foundation::POINT;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Action {
    Move,
    Resize(i32, i32),
    Stop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Layout {
    pub monitor: Rect,
    pub crop: Rect,
    pub bar: Rect,
    pub stop: Rect,
    pub dpi: u32,
}

pub(super) fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
    Rect {
        left: x,
        top: y,
        right: x + width,
        bottom: y + height,
    }
}

fn inside(r: Rect, p: POINT) -> bool {
    (r.left..r.right).contains(&p.x) && (r.top..r.bottom).contains(&p.y)
}

fn scale(dpi: u32, n: i32) -> i32 {
    (n * dpi as i32 + n.signum() * 48) / 96
}

impl Layout {
    pub fn new(monitor: Rect, crop: Rect, dpi: u32) -> Self {
        let px = |n| scale(dpi, n);
        let w = px(242).min(monitor.width());
        let h = px(34).min(monitor.height());
        let gap = px(9);
        let x = ((crop.left + crop.right - w) / 2).clamp(0, monitor.width() - w);
        let y = if crop.top >= gap + h {
            crop.top - gap - h
        } else if crop.height() >= 2 * (h + gap) {
            crop.top + gap
        } else {
            (crop.bottom + gap).min(monitor.height() - h)
        };
        let bar = rect(x, y, w, h);
        let stop = rect(bar.right - px(109), y + px(4), px(105), h - px(8));
        Self {
            monitor,
            crop,
            bar,
            stop,
            dpi,
        }
    }

    pub fn px(self, n: i32) -> i32 {
        scale(self.dpi, n)
    }

    pub fn thickness(self) -> i32 {
        self.px(2)
            .max(2)
            .min(((self.crop.width().min(self.crop.height()) - 1) / 2).max(1))
    }

    pub fn handles(self) -> impl Iterator<Item = Rect> {
        let r = self.crop;
        let a = self.px(5).min((r.width() - 1) / 2).min((r.height() - 1) / 2).max(1);
        let xs = [r.left, (r.left + r.right) / 2, r.right];
        let ys = [r.top, (r.top + r.bottom) / 2, r.bottom];
        xs.into_iter().enumerate().flat_map(move |(i, x)| {
            ys.into_iter().enumerate().filter_map(move |(j, y)| {
                let skip = (i == 1 && (j == 1 || r.width() < a * 6)) || (j == 1 && r.height() < a * 6);
                (!skip).then(|| rect(x - a, y - a, 2 * a, 2 * a))
            })
        })
    }

    pub fn hit(self, p: POINT) -> Option<Action> {
        if inside(self.stop, p) {
            return Some(Action::Stop);
        }
        if inside(self.bar, p) {
            return Some(Action::Move);
        }
        let r = self.crop;
        let s = self.thickness();
        let outer = inset(r, -s);
        if !(inside(outer, p) && !inside(inset(r, s), p)) && !self.handles().any(|h| inside(h, p)) {
            return None;
        }
        let axis = |n: i32, min: i32, max: i32| {
            let edge = self.px(12).min((max - min) / 2);
            if n < min + edge {
                -1
            } else if n >= max - edge {
                1
            } else {
                0
            }
        };
        Some(Action::Resize(axis(p.x, r.left, r.right), axis(p.y, r.top, r.bottom)))
    }
}

pub(super) fn inset(r: Rect, n: i32) -> Rect {
    Rect {
        left: r.left + n,
        top: r.top + n,
        right: r.right - n,
        bottom: r.bottom - n,
    }
}

#[derive(Clone, Copy)]
pub(super) struct Drag {
    pub start: Layout,
    pub action: Action,
    pub anchor: POINT,
}

impl Drag {
    // Always start from the original rectangle. Grabbing a corner and
    // reversing past the display boundary must not accumulate rounding error.
    pub fn update(self, p: POINT, monitors: &[Rect]) -> (Rect, Rect) {
        let mut monitor = self.start.monitor;
        let mut r = self.start.crop;
        let dx = p.x - self.anchor.x;
        let dy = p.y - self.anchor.y;
        match self.action {
            Action::Stop => {}
            Action::Move => {
                if let Some(i) = screen::pick_monitor(monitors, p.x, p.y) {
                    let target = monitors[i];
                    // Never change the capture size implicitly on a smaller display.
                    if r.width() <= target.width() && r.height() <= target.height() {
                        monitor = target;
                    }
                }
                let x = (r.left + dx + self.start.monitor.left - monitor.left).clamp(0, monitor.width() - r.width());
                // When the grip is outside the crop the pointer reaches the
                // edge before the crop can. Dock the last few pixels there.
                let y = if p.y <= monitor.top && self.start.bar.bottom <= r.top {
                    0
                } else if p.y >= monitor.bottom - 1 && self.start.bar.top >= r.bottom {
                    monitor.height() - r.height()
                } else {
                    (r.top + dy + self.start.monitor.top - monitor.top).clamp(0, monitor.height() - r.height())
                };
                r = rect(x, y, r.width(), r.height());
            }
            Action::Resize(x, y) => {
                let min = self
                    .start
                    .px(crate::commands::screen_picker_commands::MIN_SIDE as i32)
                    .min(r.width())
                    .min(r.height());
                if x < 0 {
                    r.left = (r.left + dx).clamp(0, r.right - min);
                }
                if x > 0 {
                    r.right = (r.right + dx).clamp(r.left + min, monitor.width());
                }
                if y < 0 {
                    r.top = (r.top + dy).clamp(0, r.bottom - min);
                }
                if y > 0 {
                    r.bottom = (r.bottom + dy).clamp(r.top + min, monitor.height());
                }
            }
        }
        (monitor, r)
    }
}
