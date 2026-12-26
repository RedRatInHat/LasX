//! Only the frame and the floating bar make up the window. The hole
//! between the edges belongs to the application underneath, even on clicks.
use super::geometry::{inset, rect, Layout};
use super::{failed, Rect, UserError};
use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HWND, RECT};
use windows::Win32::Graphics::Gdi::*;

fn native(r: Rect) -> RECT {
    RECT {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
    }
}

struct Region(HRGN);

impl Drop for Region {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteObject(HGDIOBJ(self.0 .0));
        }
    }
}

impl Region {
    fn new(r: Rect, radius: i32) -> Self {
        // CreateRoundRectRgn excludes the final row and column.
        Self(unsafe {
            if radius == 0 {
                CreateRectRgnIndirect(&native(r))
            } else {
                CreateRoundRectRgn(r.left, r.top, r.right + 1, r.bottom + 1, radius * 2, radius * 2)
            }
        })
    }

    fn combine(&self, other: Region, mode: RGN_COMBINE_MODE) -> Result<(), UserError> {
        if self.0.is_invalid()
            || other.0.is_invalid()
            || unsafe { CombineRgn(Some(self.0), Some(self.0), Some(other.0), mode) } == RGN_ERROR
        {
            return Err(failed());
        }
        Ok(())
    }
}

pub(super) fn shape(hwnd: HWND, l: Layout) -> Result<(), UserError> {
    let s = l.thickness();
    let ring = Region::new(inset(l.crop, -s), 0);
    ring.combine(Region::new(inset(l.crop, s), 0), RGN_DIFF)?;
    for handle in l.handles() {
        ring.combine(Region::new(handle, l.px(3)), RGN_OR)?;
    }
    ring.combine(Region::new(l.bar, l.px(10)), RGN_OR)?;
    // The system owns this region only on success.
    if unsafe { SetWindowRgn(hwnd, Some(ring.0), false) } == 0 {
        return Err(failed());
    }
    std::mem::forget(ring);
    Ok(())
}

// RGB values mirror the overlay's popover, primary and foreground colours.
// DC_BRUSH belongs to the system. The font is selected only while drawing.
pub(super) fn paint(dc: HDC, l: Layout, dark: bool, off: &str, hot: bool) {
    let px = |n| l.px(n);
    let rgb = |v: u32| COLORREF(v.swap_bytes() >> 8);
    let panel = if dark { 0x101725 } else { 0xffffff };
    let line = if dark { 0x38445a } else { 0xc6d1e4 };
    let text = if dark { 0xf1f5ff } else { 0x172033 };
    let muted = if dark { 0xa4b1c8 } else { 0x53627b };
    let blue = if dark { 0x388aff } else { 0x1767ea };
    let bar = l.bar;
    let stop = l.stop;
    unsafe {
        let brush = HBRUSH(GetStockObject(DC_BRUSH).0);
        let fill = |r, radius, color| {
            SetDCBrushColor(dc, rgb(color));
            if radius == 0 {
                FillRect(dc, &native(r), brush);
            } else {
                let region = Region::new(r, radius);
                let _ = FillRgn(dc, region.0, brush);
            }
        };
        let s = l.thickness();
        // Paint just the four edges. Never fill a monitor-sized bitmap.
        let r = l.crop;
        for x in [r.left, r.right] {
            fill(rect(x - s, r.top - s, 2 * s, r.height() + 2 * s), 0, blue);
        }
        for y in [r.top, r.bottom] {
            fill(rect(r.left - s, y - s, r.width() + 2 * s, 2 * s), 0, blue);
        }
        for h in l.handles() {
            fill(h, px(3), blue);
            let rim = px(2).min(h.width() / 2 - 1);
            if rim > 0 {
                fill(inset(h, rim), rim, 0xffffff);
            }
        }
        fill(bar, px(10), line);
        fill(inset(bar, px(1)), px(9), panel);
        let mid = (bar.top + bar.bottom) / 2;
        // Six-dot grip, live size and a separated stop button.
        for col in [12, 17] {
            for dy in [-5, 0, 5] {
                fill(rect(bar.left + px(col), mid + px(dy) - px(1), px(2), px(2)), 0, muted);
            }
        }
        let stop_bg = match (dark, hot) {
            (true, false) => 0x30202c,
            (true, true) => 0x562435,
            (false, false) => 0xffeef0,
            (false, true) => 0xffdce2,
        };
        let red = if dark { 0xff919f } else { 0xb21b3d };
        fill(stop, px(6), stop_bg);
        fill(rect(stop.left + px(10), mid - px(4), px(8), px(8)), px(2), red);
        let font = CreateFontW(
            -px(13),
            0,
            0,
            0,
            FW_SEMIBOLD.0 as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            ANTIALIASED_QUALITY,
            0,
            w!("Segoe UI"),
        );
        let old = SelectObject(dc, HGDIOBJ(font.0));
        SetBkMode(dc, TRANSPARENT);
        let label = |r, value: &str, color| {
            SetTextColor(dc, rgb(color));
            DrawTextW(
                dc,
                &mut value.encode_utf16().collect::<Vec<_>>(),
                &mut native(r),
                DT_SINGLELINE | DT_VCENTER | DT_CENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
            );
        };
        label(
            Rect {
                left: bar.left + px(22),
                right: stop.left - px(3),
                ..bar
            },
            &format!("{} × {}", r.width(), r.height()),
            text,
        );
        label(
            Rect {
                left: stop.left + px(20),
                right: stop.right - px(4),
                ..stop
            },
            off,
            red,
        );
        SelectObject(dc, old);
        let _ = DeleteObject(HGDIOBJ(font.0));
    }
}
