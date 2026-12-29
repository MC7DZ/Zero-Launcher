//! Scales the whole interface to suit the monitor the window is on.

use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{WebviewWindow, WindowEvent};

/// Last applied zoom in percent, so unchanged values are not re-applied.
static APPLIED: AtomicU32 = AtomicU32::new(0);

fn apply(window: &WebviewWindow) {
    let (Ok(Some(monitor)), Ok(size), Ok(scale)) =
        (window.current_monitor(), window.inner_size(), window.scale_factor())
    else {
        return;
    };
    if size.width == 0 || size.height == 0 || scale <= 0.0 {
        return; // minimised
    }
    // Logical pixels already include the operating system's display scaling.
    let screen_height = f64::from(monitor.size().height) / scale;
    let width = f64::from(size.width) / scale;
    let height = f64::from(size.height) / scale;
    // 1080p is the baseline; never zoom past what the window can fit.
    let zoom = (screen_height / 1080.0)
        .min(width / 1100.0)
        .min(height / 720.0)
        .clamp(0.85, 1.6);
    let percent = (zoom * 20.0).round() as u32 * 5;
    if APPLIED.swap(percent, Ordering::Relaxed) != percent {
        let _ = window.set_zoom(f64::from(percent) / 100.0);
    }
}

pub fn attach(window: &WebviewWindow) {
    APPLIED.store(0, Ordering::Relaxed);
    apply(window);
    let target = window.clone();
    window.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::Resized(_) | WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. }
        ) {
            apply(&target);
        }
    });
}
