use super::*;
use geometry::{inset, rect};
use windows::Win32::Graphics::Gdi::*;

#[test]
fn moves_on_one_monitor_and_between_displays_without_growing() {
    let m = rect(-1000, -50, 1000, 800);
    let n = rect(0, 0, 900, 1600);
    let r = rect(200, 100, 500, 400);
    let drag = Drag {
        start: Layout::new(m, r, 96),
        action: Action::Move,
        anchor: POINT { x: -650, y: 30 },
    };
    assert_eq!(
        drag.update(POINT { x: -650, y: -50 }, &[m, n]),
        (m, rect(200, 0, 500, 400))
    );
    assert_eq!(
        drag.update(POINT { x: -1100, y: 800 }, &[m, n]),
        (m, rect(0, 400, 500, 400))
    );
    assert_eq!(
        drag.update(POINT { x: 200, y: 35 }, &[m, n]),
        (n, rect(50, 55, 500, 400))
    );
    assert_eq!(
        drag.update(POINT { x: 200, y: 35 }, &[m, rect(0, 0, 300, 500)]),
        (m, rect(500, 105, 500, 400))
    );
}

#[test]
fn resize_all_edges_and_corners_without_moving_the_opposite_edge() {
    let m = rect(0, 0, 1200, 850);
    let r = rect(300, 300, 400, 200);
    let layout = Layout::new(m, r, 144);
    assert_eq!(layout.hit(POINT { x: 500, y: 400 }), None);
    for x in [-1, 0, 1] {
        for y in [-1, 0, 1] {
            if x == 0 && y == 0 {
                continue;
            }
            let anchor = POINT {
                x: 500 + 200 * x,
                y: 400 + 100 * y,
            };
            let action = layout.hit(anchor).unwrap();
            assert_eq!(action, Action::Resize(x, y));
            let drag = Drag {
                start: layout,
                action,
                anchor,
            };
            let (_, bigger) = drag.update(
                POINT {
                    x: anchor.x + 800 * x,
                    y: anchor.y + 800 * y,
                },
                &[m],
            );
            assert_eq!(bigger.left, if x < 0 { 0 } else { 300 });
            assert_eq!(bigger.right, if x > 0 { 1200 } else { 700 });
            assert_eq!(bigger.top, if y < 0 { 0 } else { 300 });
            assert_eq!(bigger.bottom, if y > 0 { 850 } else { 500 });
            let (_, small) = drag.update(
                POINT {
                    x: anchor.x - 800 * x,
                    y: anchor.y - 800 * y,
                },
                &[m],
            );
            assert_eq!(small.width(), if x == 0 { 400 } else { 12 });
            assert_eq!(small.height(), if y == 0 { 200 } else { 12 });
            assert_eq!(drag.update(anchor, &[m]), (m, r));
        }
    }
}

#[test]
fn controls_fit_at_the_screen_edges_and_do_not_cover_small_crops() {
    let m = rect(-1000, -600, 1000, 800);
    for dpi in [96, 120, 144, 192] {
        for r in [
            rect(0, 0, 1000, 800),
            rect(986, 0, 14, 18),
            rect(0, 790, 12, 10),
            rect(0, 0, 8, 8),
            rect(10, 0, 90, 84),
        ] {
            let l = Layout::new(m, r, dpi);
            assert!(region_rect(m, l.bar).is_some());
            assert_eq!(
                l.hit(POINT {
                    x: l.stop.left + 10,
                    y: l.stop.top + 10
                }),
                Some(Action::Stop)
            );
            assert_eq!(
                l.hit(POINT {
                    x: l.bar.left + 10,
                    y: l.bar.top + 10
                }),
                Some(Action::Move)
            );
            assert_eq!(
                l.hit(POINT {
                    x: r.left + r.width() / 2,
                    y: r.top + r.height() / 2
                }),
                None
            );
        }
    }
}

// The test window is the real protected control. No simulated user input
// leaves this thread and no desktop pixels are saved.
#[test]
#[ignore = "requires an interactive Windows desktop"]
fn live_editable_outline() {
    let _dpi = screen::platform::DpiAwareThread::new();
    let m = screen::platform::monitors()
        .into_iter()
        .find(|m| m.left == 0 && m.top == 0)
        .unwrap();
    let area = Area {
        monitor: m,
        crop: rect(120, 180, 420, 230),
        display: display_key(m).unwrap(),
    };
    let edits = Rc::new(RefCell::new(Vec::new()));
    let log = edits.clone();
    Outline::show(area.clone(), true, "Выключить".into(), move |_, next| {
        log.borrow_mut().push(next.cloned());
        true
    })
    .unwrap();
    let frame = current().unwrap();
    let hwnd = frame.hwnd;
    let send = |msg, x: i32, y: i32| unsafe {
        SendMessageW(hwnd, msg, None, Some(LPARAM(((y << 16) | (x & 0xffff)) as isize)));
    };
    let bar = frame.layout.get().bar;
    let x = bar.left + 36;
    let y = bar.top + 15;
    unsafe {
        let r = CreateRectRgn(0, 0, 0, 0);
        assert_ne!(GetWindowRgn(hwnd, r), RGN_ERROR);
        assert!(PtInRegion(r, x, y).as_bool());
        assert!(PtInRegion(r, 120, 200).as_bool());
        assert!(!PtInRegion(r, 300, 240).as_bool());
        let _ = DeleteObject(HGDIOBJ(r.0));
        assert_ne!(WindowFromPoint(POINT { x: 300, y: 240 }), hwnd);
        assert_eq!(WindowFromPoint(POINT { x, y }), hwnd);
    }
    let check_cursor = || unsafe {
        let before = GetCursor();
        assert_eq!(SendMessageW(hwnd, WM_SETCURSOR, None, None), LRESULT(1));
        assert_eq!(GetCursor(), before);
    };
    check_cursor();
    send(WM_LBUTTONDOWN, x, y);
    check_cursor();
    send(WM_MOUSEMOVE, x + 50, y + 30);
    assert!(!frame.visible_at(area.crop));
    assert!(edits.borrow().is_empty());
    send(WM_LBUTTONUP, x + 50, y + 30);
    let moved = rect(170, 210, 420, 230);
    assert!(frame.visible_at(moved));
    assert_eq!(edits.borrow()[0].as_ref().unwrap().crop, moved);
    send(WM_LBUTTONDOWN, 590, 440);
    check_cursor();
    send(WM_MOUSEMOVE, 660, 455);
    send(WM_LBUTTONUP, 660, 455);
    let resized = rect(170, 210, 490, 245);
    assert!(frame.visible_at(resized));
    assert_eq!(edits.borrow()[1].as_ref().unwrap().crop, resized);
    send(WM_LBUTTONDOWN, 170, 225);
    send(WM_MOUSEMOVE, 120, 225);
    send(WM_CANCELMODE, 0, 0);
    assert!(frame.visible_at(resized));
    assert_eq!(edits.borrow().len(), 2);
    let button = inset(frame.layout.get().stop, 8);
    send(WM_LBUTTONDOWN, button.left, button.top);
    send(WM_LBUTTONUP, 0, 0);
    assert!(current().is_some());
    send(WM_LBUTTONDOWN, button.left, button.top);
    send(WM_LBUTTONUP, button.left, button.top);
    assert!(current().is_none());
    assert!(edits.borrow()[2].is_none());
    assert!(!unsafe { IsWindowVisible(hwnd) }.as_bool());
    drop(frame);
    assert!(!unsafe { IsWindow(Some(hwnd)) }.as_bool());
}
