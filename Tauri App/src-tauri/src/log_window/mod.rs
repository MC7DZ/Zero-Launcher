//! Native (Slint) game log window. It runs as its own process,
//! `ZeroLauncher --log-window <log file> <title> <accent>`, and follows the
//! `.jsonl` file the launcher already writes for each instance.

use crate::models::LauncherSettings;
use slint::{ComponentHandle, Model, SharedString, VecModel};
use std::{
    cell::RefCell,
    collections::HashSet,
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
    rc::Rc,
    time::SystemTime,
};

slint::include_modules!();

/// Log files that already have a window, so one isn't opened twice.
static OPEN: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

pub const FLAG: &str = "--log-window";
const MAX_LINES: usize = 20_000;
const INITIAL_WINDOW: usize = 1_500;
const LAZY_CHUNK: usize = 1_500;
const DEFAULT_WRAP_COLS: usize = 100;
// mclo.gs limits
const UPLOAD_MAX_LINES: usize = 25_000;
const UPLOAD_MAX_BYTES: usize = 10 * 1024 * 1024;

/// Open the window in a new process.
pub fn spawn(
    file: &std::path::Path,
    title: &str,
    accent: &str,
    icon: &str,
    logs_dir: &str,
) -> std::io::Result<()> {
    let file = file.to_path_buf();
    let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
    if open.contains(&file) {
        return Ok(());
    }
    let mut child = std::process::Command::new(std::env::current_exe()?)
        .arg(FLAG)
        .arg(&file)
        .arg(title)
        .arg(accent)
        .arg(icon)
        .arg(logs_dir)
        .spawn()?;
    // Collect the exit status so closed windows don't linger as zombies.
    open.push(file.clone());
    std::thread::spawn(move || {
        let _ = child.wait();
        OPEN.lock().unwrap_or_else(|e| e.into_inner()).retain(|f| f != &file);
    });
    Ok(())
}

#[derive(serde::Deserialize)]
struct Entry {
    timestamp: String,
    level: String,
    message: String,
}

#[derive(Default)]
struct Log {
    path: PathBuf,
    offset: u64,
    lines: Vec<Entry>,
    cleared_from: usize,
    window_start: usize,
    wrap_cols: usize,
    selected: HashSet<usize>,
    anchor: Option<usize>,
    cursor: Option<usize>,
}

impl Log {
    /// Read newly completed lines. Returns (file was restarted, new entries).
    fn read(&mut self) -> (bool, usize) {
        let Ok(mut file) = std::fs::File::open(&self.path) else {
            return (false, 0);
        };
        let len = file.metadata().map(|m| m.len()).unwrap_or(0);
        let restarted = len < self.offset; // the game was relaunched
        if restarted {
            self.offset = 0;
            self.lines.clear();
            self.cleared_from = 0;
            self.window_start = 0;
            self.selected.clear();
            self.anchor = None;
            self.cursor = None;
        }
        let mut bytes = Vec::new();
        if file.seek(SeekFrom::Start(self.offset)).is_err() || file.read_to_end(&mut bytes).is_err()
        {
            return (restarted, 0);
        }
        let Some(end) = bytes.iter().rposition(|&b| b == b'\n') else {
            return (restarted, 0);
        };
        self.offset += end as u64 + 1;
        let before = self.lines.len();
        self.lines.extend(
            bytes[..end]
                .split(|&b| b == b'\n')
                .filter_map(|l| serde_json::from_slice(l).ok()),
        );
        (restarted, self.lines.len() - before)
    }
}

fn parse_hex_color(hex: &str) -> Option<(u8, u8, u8)> {
    let s = hex.trim().trim_start_matches('#');
    match s.len() {
        6 => {
            let v = u32::from_str_radix(s, 16).ok()?;
            Some((((v >> 16) & 0xff) as u8, ((v >> 8) & 0xff) as u8, (v & 0xff) as u8))
        }
        3 => {
            let v = u32::from_str_radix(s, 16).ok()?;
            let r = ((v >> 8) & 0xf) as u8;
            let g = ((v >> 4) & 0xf) as u8;
            let b = (v & 0xf) as u8;
            Some((r * 17, g * 17, b * 17))
        }
        _ => None,
    }
}

fn to_slint_color(hex: &str, fallback: &str) -> slint::Color {
    let (r, g, b) = parse_hex_color(hex)
        .or_else(|| parse_hex_color(fallback))
        .unwrap_or((0x11, 0x11, 0x14));
    slint::Color::from_rgb_u8(r, g, b)
}

fn is_light_color(hex: &str) -> bool {
    let Some((r, g, b)) = parse_hex_color(hex) else {
        return false;
    };
    let lum = 0.2126 * (r as f32) + 0.7152 * (g as f32) + 0.0722 * (b as f32);
    lum > 140.0
}

fn settings_path() -> PathBuf {
    crate::boot_appearance::data_dir().join("settings.json")
}

/// The log window's own preference. It's a marker file rather than a launcher
/// setting, so this separate process never rewrites settings.json.
fn colorful_off_path() -> PathBuf {
    crate::boot_appearance::data_dir().join("log-colors-off")
}

fn load_launcher_settings() -> LauncherSettings {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<LauncherSettings>(&raw).ok())
        .unwrap_or_default()
}

fn apply_launcher_settings(window: &LogWindow, fallback_accent: &str) {
    let s = load_launcher_settings();
    let accent_hex = if s.accent_color.trim().is_empty() {
        fallback_accent
    } else {
        &s.accent_color
    };
    window.set_accent(to_slint_color(accent_hex, "#B7B7B7"));
    window.set_window_bg(to_slint_color(&s.bg_color, "#0a0a0f"));
    window.set_panel_bg(to_slint_color(&s.panel_bg_color, "#13131a"));
    window.set_log_bg(to_slint_color(&s.log_bg_color, "#060608"));
    window.set_search_bg(to_slint_color(&s.search_bg_color, "#1a1a24"));
    window.set_text_fg(to_slint_color(&s.text_color, "#e2e2ea"));
    window.set_is_light(is_light_color(&s.bg_color));

    let radius_px: f32 = match s.corner_style.as_str() {
        "sharp" => 2.0,
        "pill" | "round" | "rounded" => 12.0,
        "custom" => (s.corner_custom_radius as f32).clamp(2.0, 14.0),
        _ => 6.0,
    };
    window.set_ui_radius(radius_px);
    window.set_colorful(!colorful_off_path().exists());

    let font = s.font_family.trim();
    if !font.is_empty() {
        window.set_ui_font(font.into());
    }
}

/// Zero-allocation ASCII case-insensitive substring check; returns `(start, end)`
/// byte range of the first match in `haystack`.
fn find_match_range(haystack: &str, needle: &str, needle_is_ascii: bool) -> Option<(usize, usize)> {
    if needle.is_empty() {
        return None;
    }
    if needle_is_ascii {
        let nb = needle.as_bytes();
        let pos = haystack
            .as_bytes()
            .windows(nb.len())
            .position(|w| w.eq_ignore_ascii_case(nb))?;
        Some((pos, pos + nb.len()))
    } else {
        let lower_hay = haystack.to_lowercase();
        let pos = lower_hay.find(needle)?;
        // Map back safely only if byte lengths match; otherwise highlight whole match via char count.
        if lower_hay.len() == haystack.len() {
            Some((pos, pos + needle.len()))
        } else {
            None
        }
    }
}

fn matches_query(haystack: &str, needle: &str, needle_is_ascii: bool) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle_is_ascii {
        let nb = needle.as_bytes();
        haystack
            .as_bytes()
            .windows(nb.len())
            .any(|w| w.eq_ignore_ascii_case(nb))
    } else {
        haystack.to_lowercase().contains(needle)
    }
}

fn entry_visible(window: &LogWindow, e: &Entry, needle: &str, needle_is_ascii: bool) -> bool {
    let shown = match e.level.as_str() {
        "ERROR" => window.get_error(),
        "WARN" => window.get_warn(),
        "DEBUG" => window.get_debug(),
        _ => window.get_info(),
    };
    shown && matches_query(&e.message, needle, needle_is_ascii)
}

fn visible_entry_indices(window: &LogWindow, log: &Log) -> Vec<usize> {
    let raw_search = window.get_search();
    let needle_is_ascii = raw_search.is_ascii();
    let needle = if needle_is_ascii {
        raw_search.to_string()
    } else {
        raw_search.to_lowercase()
    };
    log.lines
        .iter()
        .enumerate()
        .skip(log.cleared_from)
        .filter(|(_, e)| entry_visible(window, e, &needle, needle_is_ascii))
        .map(|(idx, _)| idx)
        .collect()
}

fn split_highlight(chunk: &str, needle: &str, needle_is_ascii: bool) -> (SharedString, SharedString, SharedString) {
    if let Some((start, end)) = find_match_range(chunk, needle, needle_is_ascii) {
        (
            chunk[..start].into(),
            chunk[start..end].into(),
            chunk[end..].into(),
        )
    } else {
        (SharedString::new(), SharedString::new(), chunk.into())
    }
}

/// What a line is about, for colorful mode. Game output often arrives as INFO
/// with the real level inside the message, so the text is checked too.
/// 0 plain, 1 error, 2 warning, 3 stack trace, 4 success, 5 loading, 6 chat.
fn tone_of(e: &Entry) -> i32 {
    let m = e.message.as_str();
    let has = |words: &[&str]| words.iter().any(|w| m.contains(w));
    // Chat comes first, so a player typing "ERROR" isn't painted as one.
    if has(&["[CHAT]"]) {
        6
    } else if m.trim_start().starts_with("at ") || has(&["Caused by:"]) {
        3
    } else if e.level == "ERROR" && !has(&["/INFO]", "/WARN]"]) || has(&["/ERROR]", "/FATAL]", "Exception"]) {
        1
    } else if e.level == "WARN" || has(&["/WARN]"]) {
        2
    } else if has(&["Done (", "uccessfully", "Setting user:", "joined the game"]) {
        4
    } else if has(&["Loading ", "mixin", "Mixin", "Reloading", "Preparing "]) {
        5
    } else {
        0
    }
}

/// Split `msg` into fixed-width visual chunks (preferring whitespace boundaries)
/// so Slint's `ListView` can keep a uniform row height and scroll at 60+ fps.
#[allow(clippy::too_many_arguments)]
fn push_wrapped_rows(
    out: &mut Vec<Row>,
    e: &Entry,
    entry_idx: usize,
    selected: bool,
    wrap: bool,
    cols: usize,
    needle: &str,
    needle_is_ascii: bool,
) {
    let msg = e.message.as_str();
    let idx = entry_idx as i32;
    let tone = tone_of(e);
    if !wrap || msg.len() <= cols {
        let (pre, hit, post) = split_highlight(msg, needle, needle_is_ascii);
        out.push(Row {
            time: e.timestamp.as_str().into(),
            level: e.level.as_str().into(),
            pre,
            hit,
            post,
            is_cont: false,
            entry_idx: idx,
            tone,
            selected,
        });
        return;
    }

    let mut rest = msg;
    let mut is_cont = false;
    while !rest.is_empty() {
        if rest.chars().count() <= cols {
            let (pre, hit, post) = split_highlight(rest, needle, needle_is_ascii);
            out.push(Row {
                time: if is_cont {
                    SharedString::new()
                } else {
                    e.timestamp.as_str().into()
                },
                level: e.level.as_str().into(),
                pre,
                hit,
                post,
                is_cont,
                entry_idx: idx,
                tone,
                selected,
            });
            break;
        }
        let split_limit = rest
            .char_indices()
            .nth(cols)
            .map(|(i, _)| i)
            .unwrap_or(rest.len());
        let slice = &rest[..split_limit];
        let cut = slice
            .rfind(|c: char| c.is_ascii_whitespace())
            .filter(|&pos| pos >= split_limit / 2)
            .unwrap_or(split_limit);

        let chunk = rest[..cut].trim_end();
        let (pre, hit, post) = split_highlight(chunk, needle, needle_is_ascii);
        out.push(Row {
            time: if is_cont {
                SharedString::new()
            } else {
                e.timestamp.as_str().into()
            },
            level: e.level.as_str().into(),
            pre,
            hit,
            post,
            is_cont,
            entry_idx: idx,
            tone,
            selected,
        });
        rest = rest[cut..].trim_start();
        is_cont = true;
    }
}

/// Update `row.selected` on the existing `VecModel` in-place without rebuilding rows.
fn sync_selection(window: &LogWindow, log: &Log, model: &VecModel<Row>) {
    for i in 0..model.row_count() {
        if let Some(mut r) = model.row_data(i) {
            let want = log.selected.contains(&(r.entry_idx as usize));
            if r.selected != want {
                r.selected = want;
                model.set_row_data(i, r);
            }
        }
    }
    window.set_selected_count(log.selected.len() as i32);
}

/// Bring the visible rows up to date. `from` is the first unseen line index.
fn show(window: &LogWindow, log: &mut Log, model: &VecModel<Row>, from: usize) {
    if log.lines.len() > MAX_LINES + 1000 {
        let drop_count = log.lines.len() - MAX_LINES;
        log.lines.drain(..drop_count);
        log.cleared_from = log.cleared_from.saturating_sub(drop_count);
        log.window_start = log.window_start.saturating_sub(drop_count);
        log.selected = log
            .selected
            .iter()
            .filter_map(|&idx| idx.checked_sub(drop_count))
            .collect();
        log.anchor = log.anchor.and_then(|a| a.checked_sub(drop_count));
        log.cursor = log.cursor.and_then(|c| c.checked_sub(drop_count));
        show(window, log, model, log.cleared_from);
        return;
    }

    let raw_search = window.get_search();
    let needle_is_ascii = raw_search.is_ascii();
    let needle = if needle_is_ascii {
        raw_search.to_string()
    } else {
        raw_search.to_lowercase()
    };
    let wrap = window.get_wrap();
    let cols = log.wrap_cols.max(48);

    let full_rebuild = from <= log.cleared_from || from < log.window_start;
    if full_rebuild {
        // Lazy window: render the latest `INITIAL_WINDOW` entries first; older
        // chunks are prepended on demand when scrolling near the top.
        log.window_start = if raw_search.is_empty() {
            log.lines.len().saturating_sub(INITIAL_WINDOW).max(log.cleared_from)
        } else {
            log.cleared_from
        };
        let mut built = Vec::with_capacity(log.lines.len().saturating_sub(log.window_start));
        for (idx, e) in log.lines.iter().enumerate().skip(log.window_start) {
            if entry_visible(window, e, &needle, needle_is_ascii) {
                let sel = log.selected.contains(&idx);
                push_wrapped_rows(&mut built, e, idx, sel, wrap, cols, &needle, needle_is_ascii);
            }
        }
        model.set_vec(built);
    } else if from < log.lines.len() {
        let mut added = Vec::new();
        for (idx, e) in log.lines.iter().enumerate().skip(from) {
            if entry_visible(window, e, &needle, needle_is_ascii) {
                let sel = log.selected.contains(&idx);
                push_wrapped_rows(&mut added, e, idx, sel, wrap, cols, &needle, needle_is_ascii);
            }
        }
        for r in added {
            model.push(r);
        }
    }

    let total = log.lines.len().saturating_sub(log.cleared_from);
    let shown_rows = model.row_count();
    if raw_search.is_empty() {
        window.set_match_info(SharedString::new());
    } else {
        let matched_entries = log
            .lines
            .iter()
            .skip(log.cleared_from)
            .filter(|e| entry_visible(window, e, &needle, needle_is_ascii))
            .count();
        let info = if matched_entries == 1 {
            "1 match".to_string()
        } else {
            format!("{matched_entries} matches")
        };
        window.set_match_info(info.into());
    }

    let status: SharedString = if raw_search.is_empty()
        && window.get_info()
        && window.get_warn()
        && window.get_error()
        && window.get_debug()
    {
        format!("{total} lines").into()
    } else {
        format!("{shown_rows} rows ({total} total lines)").into()
    };
    window.set_status(status);
    window.set_selected_count(log.selected.len() as i32);

    if window.get_follow() {
        window.invoke_to_bottom();
    }
}

fn set_feedback_flash(
    window: &LogWindow,
    timer: &Rc<slint::Timer>,
    text: &str,
    mark_copied: bool,
) {
    window.set_feedback(text.into());
    if mark_copied {
        window.set_copied(true);
    }
    let weak = window.as_weak();
    timer.start(
        slint::TimerMode::SingleShot,
        std::time::Duration::from_millis(1500),
        move || {
            if let Some(w) = weak.upgrade() {
                w.set_feedback(SharedString::new());
                if mark_copied {
                    w.set_copied(false);
                }
            }
        },
    );
}

/// The newest part of the log that fits mclo.gs's limits. The end is kept
/// because that's where errors and crashes show up.
fn upload_text(entries: &[Entry]) -> String {
    let mut text = String::new();
    for e in entries {
        text.push_str(&format!("[{}] [{}] {}\n", e.timestamp, e.level, e.message));
    }
    let mut start = text.len().saturating_sub(UPLOAD_MAX_BYTES);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    // Walk back from the end to find where the last allowed line begins.
    if let Some((i, _)) = text.rmatch_indices('\n').nth(UPLOAD_MAX_LINES) {
        start = start.max(i + 1);
    }
    text.split_off(start)
}

#[derive(serde::Deserialize)]
struct UploadResponse {
    success: bool,
    url: Option<String>,
    error: Option<String>,
}

async fn upload_to_mclogs(content: String) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let response: UploadResponse = client
        .post("https://api.mclo.gs/1/log")
        .json(&serde_json::json!({ "content": content, "source": "ZeroLauncher" }))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    match response.url {
        Some(url) if response.success => Ok(url),
        _ => Err(response.error.unwrap_or_else(|| "unknown error".to_string())),
    }
}

pub fn run(
    file: PathBuf,
    title: &str,
    accent: &str,
    icon: &str,
    logs_dir: &str,
) -> Result<(), slint::PlatformError> {
    let window = LogWindow::new()?;
    window.set_heading(title.into());
    apply_launcher_settings(&window, accent);
    let icon_trimmed = icon.trim();
    if !icon_trimmed.is_empty() {
        let p = std::path::Path::new(icon_trimmed);
        if p.exists() {
            if let Ok(img) = slint::Image::load_from_path(p) {
                window.set_custom_icon(img);
                window.set_has_custom_icon(true);
            }
        } else {
            window.set_loader_kind(icon_trimmed.to_lowercase().into());
        }
    }

    let model = Rc::new(VecModel::<Row>::default());
    window.set_rows(model.clone().into());
    let folder = if !logs_dir.trim().is_empty() {
        Some(PathBuf::from(logs_dir.trim()))
    } else {
        file.parent().map(PathBuf::from)
    };
    let log = Rc::new(RefCell::new(Log {
        path: file,
        wrap_cols: DEFAULT_WRAP_COLS,
        ..Default::default()
    }));

    log.borrow_mut().read();
    show(&window, &mut log.borrow_mut(), &model, 0);

    let feedback_timer = Rc::new(slint::Timer::default());

    window.on_colorful_changed(|on| {
        // Best effort: if this fails, the choice just isn't remembered.
        let _ = if on {
            std::fs::remove_file(colorful_off_path())
        } else {
            std::fs::write(colorful_off_path(), "")
        };
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_filter_changed(move || {
        if let Some(w) = weak.upgrade() {
            let mut guard = l.borrow_mut();
            let from = guard.cleared_from;
            show(&w, &mut guard, &m, from);
        }
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_wrap_changed(move |cols| {
        if let Some(w) = weak.upgrade() {
            let cols = (cols as usize).max(48);
            let mut guard = l.borrow_mut();
            if guard.wrap_cols.abs_diff(cols) >= 4 {
                guard.wrap_cols = cols;
                let from = guard.cleared_from;
                show(&w, &mut guard, &m, from);
            }
        }
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_clear_logs(move || {
        if let Some(w) = weak.upgrade() {
            let mut guard = l.borrow_mut();
            guard.cleared_from = guard.lines.len();
            guard.window_start = guard.cleared_from;
            guard.selected.clear();
            guard.anchor = None;
            guard.cursor = None;
            let from = guard.cleared_from;
            show(&w, &mut guard, &m, from);
        }
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_load_more_above(move || {
        let Some(w) = weak.upgrade() else { return };
        let mut guard = l.borrow_mut();
        if guard.window_start <= guard.cleared_from {
            return;
        }
        let new_start = guard.window_start.saturating_sub(LAZY_CHUNK).max(guard.cleared_from);
        let raw_search = w.get_search();
        let needle_is_ascii = raw_search.is_ascii();
        let needle = if needle_is_ascii {
            raw_search.to_string()
        } else {
            raw_search.to_lowercase()
        };
        let wrap = w.get_wrap();
        let cols = guard.wrap_cols.max(48);

        let mut prepended = Vec::new();
        for idx in new_start..guard.window_start {
            let e = &guard.lines[idx];
            if entry_visible(&w, e, &needle, needle_is_ascii) {
                let sel = guard.selected.contains(&idx);
                push_wrapped_rows(&mut prepended, e, idx, sel, wrap, cols, &needle, needle_is_ascii);
            }
        }
        let added_count = prepended.len();
        guard.window_start = new_start;
        if added_count > 0 {
            prepended.extend(m.iter());
            m.set_vec(prepended);
            let row_h = (w.get_log_font_px() as f32 * 1.75).round();
            w.invoke_shift_scroll(-(added_count as f32) * row_h);
        }
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_row_clicked(move |idx, ctrl, shift| {
        let Some(w) = weak.upgrade() else { return };
        let clicked = idx as usize;
        let mut guard = l.borrow_mut();
        if shift {
            if let Some(anchor) = guard.anchor {
                let visible = visible_entry_indices(&w, &guard);
                if let (Some(pos_a), Some(pos_b)) = (
                    visible.iter().position(|&x| x == anchor),
                    visible.iter().position(|&x| x == clicked),
                ) {
                    let (lo, hi) = if pos_a <= pos_b {
                        (pos_a, pos_b)
                    } else {
                        (pos_b, pos_a)
                    };
                    if !ctrl {
                        guard.selected.clear();
                    }
                    for &entry_id in &visible[lo..=hi] {
                        guard.selected.insert(entry_id);
                    }
                    guard.cursor = Some(clicked);
                } else {
                    guard.selected.clear();
                    guard.selected.insert(clicked);
                    guard.anchor = Some(clicked);
                    guard.cursor = Some(clicked);
                }
            } else {
                guard.selected.clear();
                guard.selected.insert(clicked);
                guard.anchor = Some(clicked);
                guard.cursor = Some(clicked);
            }
        } else if ctrl {
            if !guard.selected.remove(&clicked) {
                guard.selected.insert(clicked);
            }
            guard.anchor = Some(clicked);
            guard.cursor = Some(clicked);
        } else {
            guard.selected.clear();
            guard.selected.insert(clicked);
            guard.anchor = Some(clicked);
            guard.cursor = Some(clicked);
        }
        sync_selection(&w, &guard, &m);
    });

    let (weak, l, ft) = (window.as_weak(), log.clone(), feedback_timer.clone());
    window.on_row_double_clicked(move |idx| {
        let Some(w) = weak.upgrade() else { return };
        let guard = l.borrow();
        if let Some(e) = guard.lines.get(idx as usize) {
            let line = format!("[{}] [{}] {}", e.timestamp, e.level, e.message);
            w.invoke_copy(line.into());
            set_feedback_flash(&w, &ft, "Copied line", false);
        }
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_select_all_rows(move || {
        let Some(w) = weak.upgrade() else { return };
        let visible = visible_entry_indices(&w, &l.borrow());
        let mut guard = l.borrow_mut();
        guard.selected = visible.iter().copied().collect();
        guard.anchor = visible.first().copied();
        guard.cursor = visible.last().copied();
        sync_selection(&w, &guard, &m);
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_clear_selection(move || {
        let Some(w) = weak.upgrade() else { return };
        let mut guard = l.borrow_mut();
        if !guard.selected.is_empty() {
            guard.selected.clear();
            guard.anchor = None;
            guard.cursor = None;
            sync_selection(&w, &guard, &m);
        }
    });

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_step_selection(move |delta, shift| {
        let Some(w) = weak.upgrade() else { return };
        let visible = visible_entry_indices(&w, &l.borrow());
        if visible.is_empty() {
            return;
        }
        let mut guard = l.borrow_mut();
        let next_pos = match guard
            .cursor
            .and_then(|c| visible.iter().position(|&x| x == c))
        {
            Some(pos) => {
                if delta < 0 {
                    pos.saturating_sub(1)
                } else {
                    (pos + 1).min(visible.len() - 1)
                }
            }
            None => {
                if delta < 0 {
                    visible.len() - 1
                } else {
                    0
                }
            }
        };
        let target = visible[next_pos];
        if shift {
            let anchor = guard.anchor.unwrap_or(target);
            guard.anchor = Some(anchor);
            if let Some(pos_a) = visible.iter().position(|&x| x == anchor) {
                let (lo, hi) = if pos_a <= next_pos {
                    (pos_a, next_pos)
                } else {
                    (next_pos, pos_a)
                };
                guard.selected.clear();
                for &id in &visible[lo..=hi] {
                    guard.selected.insert(id);
                }
            }
        } else {
            guard.selected.clear();
            guard.selected.insert(target);
            guard.anchor = Some(target);
        }
        guard.cursor = Some(target);
        sync_selection(&w, &guard, &m);
    });

    let (weak, l, ft) = (window.as_weak(), log.clone(), feedback_timer.clone());
    window.on_copy_shown(move || {
        let Some(w) = weak.upgrade() else { return };
        let guard = l.borrow();
        let mut text = String::new();
        let count = if !guard.selected.is_empty() {
            let mut indices: Vec<usize> = guard.selected.iter().copied().collect();
            indices.sort_unstable();
            let mut n = 0usize;
            for idx in indices {
                if let Some(e) = guard.lines.get(idx) {
                    text.push('[');
                    text.push_str(&e.timestamp);
                    text.push_str("] [");
                    text.push_str(&e.level);
                    text.push_str("] ");
                    text.push_str(&e.message);
                    text.push('\n');
                    n += 1;
                }
            }
            n
        } else {
            let raw_search = w.get_search();
            let needle_is_ascii = raw_search.is_ascii();
            let needle = if needle_is_ascii {
                raw_search.to_string()
            } else {
                raw_search.to_lowercase()
            };
            let mut n = 0usize;
            for e in guard.lines.iter().skip(guard.cleared_from) {
                if entry_visible(&w, e, &needle, needle_is_ascii) {
                    text.push('[');
                    text.push_str(&e.timestamp);
                    text.push_str("] [");
                    text.push_str(&e.level);
                    text.push_str("] ");
                    text.push_str(&e.message);
                    text.push('\n');
                    n += 1;
                }
            }
            n
        };
        w.invoke_copy(text.into());
        let msg = if guard.selected.is_empty() {
            format!("Copied {count} lines")
        } else if count == 1 {
            "Copied 1 selected line".to_string()
        } else {
            format!("Copied {count} selected lines")
        };
        set_feedback_flash(&w, &ft, &msg, true);
    });

    // Called once the popup has been confirmed.
    let (weak, l, ft) = (window.as_weak(), log.clone(), feedback_timer.clone());
    window.on_upload_logs(move || {
        let Some(w) = weak.upgrade() else { return };
        if w.get_upload_label() == "Uploading…" {
            return;
        }
        let content = {
            let guard = l.borrow();
            upload_text(&guard.lines[guard.cleared_from..])
        };
        if content.is_empty() {
            w.set_upload_label("Upload".into());
            set_feedback_flash(&w, &ft, "Nothing to upload", false);
            return;
        }
        w.set_upload_label("Uploading…".into());
        w.set_upload_url(SharedString::new());
        let weak = w.as_weak();
        std::thread::spawn(move || {
            let result = tauri::async_runtime::block_on(upload_to_mclogs(content));
            let _ = weak.upgrade_in_event_loop(move |w| {
                w.set_upload_label("Upload".into());
                match result {
                    Ok(url) => {
                        w.invoke_copy(url.as_str().into());
                        w.set_upload_url(url.into());
                        w.set_feedback("Link copied!".into());
                    }
                    Err(e) => w.set_feedback(format!("Upload failed: {e}").into()),
                }
            });
        });
    });

    let weak = window.as_weak();
    window.on_open_upload(move || {
        if let Some(w) = weak.upgrade() {
            let _ = open::that(w.get_upload_url().as_str());
        }
    });

    window.on_open_folder(move || {
        if let Some(dir) = &folder {
            let _ = open::that(dir);
        }
    });

    let timer = slint::Timer::default();
    let weak = window.as_weak();
    let accent_fallback = accent.to_string();
    let mut last_settings_mtime: Option<SystemTime> =
        std::fs::metadata(settings_path()).and_then(|m| m.modified()).ok();
    let mut tick: u8 = 0;

    timer.start(
        slint::TimerMode::Repeated,
        std::time::Duration::from_millis(250),
        move || {
            let Some(w) = weak.upgrade() else { return };

            // Poll settings.json mtime once per second so launcher theme changes apply live.
            tick = tick.wrapping_add(1);
            if tick % 4 == 0 {
                let mtime = std::fs::metadata(settings_path()).and_then(|m| m.modified()).ok();
                if mtime != last_settings_mtime {
                    last_settings_mtime = mtime;
                    apply_launcher_settings(&w, &accent_fallback);
                }
            }

            let mut log = log.borrow_mut();
            let (restarted, added) = log.read();
            if restarted || added > 0 {
                let from = if restarted {
                    0
                } else {
                    log.lines.len() - added
                };
                show(&w, &mut log, &model, from);
            }
        },
    );

    window.run()
}
