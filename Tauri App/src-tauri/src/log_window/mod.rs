//! Native (Slint) game log window. It runs as its own process,
//! `ZeroLauncher --log-window <log file> <title> <accent>`, and follows the
//! `.jsonl` file the launcher already writes for each instance.

use slint::{ComponentHandle, Model, SharedString, VecModel};
use std::{cell::RefCell, io::{Read, Seek, SeekFrom}, path::PathBuf, rc::Rc};

slint::include_modules!();

/// Log files that already have a window, so one isn't opened twice.
static OPEN: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

pub const FLAG: &str = "--log-window";
const MAX_LINES: usize = 20_000;

/// Open the window in a new process.
pub fn spawn(file: &std::path::Path, title: &str, accent: &str) -> std::io::Result<()> {
    let file = file.to_path_buf();
    let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
    if open.contains(&file) {
        return Ok(());
    }
    let mut child = std::process::Command::new(std::env::current_exe()?)
        .arg(FLAG).arg(&file).arg(title).arg(accent)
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
struct Entry { timestamp: String, level: String, message: String }

#[derive(Default)]
struct Log { path: PathBuf, offset: u64, lines: Vec<Entry> }

impl Log {
    /// Read newly completed lines. Returns (file was restarted, new entries).
    fn read(&mut self) -> (bool, usize) {
        let Ok(mut file) = std::fs::File::open(&self.path) else { return (false, 0) };
        let len = file.metadata().map(|m| m.len()).unwrap_or(0);
        let restarted = len < self.offset; // the game was relaunched
        if restarted {
            self.offset = 0;
            self.lines.clear();
        }
        let mut bytes = Vec::new();
        if file.seek(SeekFrom::Start(self.offset)).is_err() || file.read_to_end(&mut bytes).is_err() {
            return (restarted, 0);
        }
        let Some(end) = bytes.iter().rposition(|&b| b == b'\n') else { return (restarted, 0) };
        self.offset += end as u64 + 1;
        let before = self.lines.len();
        self.lines.extend(
            bytes[..end].split(|&b| b == b'\n').filter_map(|l| serde_json::from_slice(l).ok()),
        );
        (restarted, self.lines.len() - before)
    }
}

fn row(window: &LogWindow, e: &Entry, needle: &str) -> Option<Row> {
    let shown = match e.level.as_str() {
        "ERROR" => window.get_error(),
        "WARN" => window.get_warn(),
        _ => window.get_info(),
    };
    (shown && e.message.to_lowercase().contains(needle)).then(|| Row {
        time: e.timestamp.as_str().into(),
        level: e.level.as_str().into(),
        message: e.message.as_str().into(),
    })
}

/// Bring the visible rows up to date. `from` is the first unseen line.
fn show(window: &LogWindow, log: &mut Log, model: &VecModel<Row>, from: usize) {
    let needle = window.get_search().to_lowercase();
    if from == 0 {
        model.set_vec(log.lines.iter().filter_map(|e| row(window, e, &needle)).collect::<Vec<_>>());
    } else {
        for e in &log.lines[from..] {
            if let Some(r) = row(window, e, &needle) {
                model.push(r);
            }
        }
    }
    if log.lines.len() > MAX_LINES + 1000 {
        log.lines.drain(..log.lines.len() - MAX_LINES);
        show(window, log, model, 0);
        return;
    }
    let status: SharedString = format!("{} of {} lines", model.row_count(), log.lines.len()).into();
    window.set_status(status);
}

pub fn run(file: PathBuf, title: &str, accent: &str) -> Result<(), slint::PlatformError> {
    let window = LogWindow::new()?;
    window.set_heading(title.into());
    if let Ok(rgb) = u32::from_str_radix(accent.trim_start_matches('#'), 16) {
        window.set_accent(slint::Color::from_argb_encoded(0xff00_0000 | rgb));
    }
    let model = Rc::new(VecModel::<Row>::default());
    window.set_rows(model.clone().into());
    let folder = file.parent().map(PathBuf::from);
    let log = Rc::new(RefCell::new(Log { path: file, ..Default::default() }));
    log.borrow_mut().read();
    show(&window, &mut log.borrow_mut(), &model, 0);

    let (weak, l, m) = (window.as_weak(), log.clone(), model.clone());
    window.on_filter_changed(move || {
        if let Some(w) = weak.upgrade() { show(&w, &mut l.borrow_mut(), &m, 0); }
    });
    let (weak, m) = (window.as_weak(), model.clone());
    window.on_copy_shown(move || {
        let text: String = m.iter().map(|r| format!("[{}] [{}] {}\n", r.time, r.level, r.message)).collect();
        if let Some(w) = weak.upgrade() { w.invoke_copy(text.into()); }
    });
    window.on_open_folder(move || {
        if let Some(dir) = &folder { let _ = open::that(dir); }
    });

    let timer = slint::Timer::default();
    let weak = window.as_weak();
    timer.start(slint::TimerMode::Repeated, std::time::Duration::from_millis(250), move || {
        let Some(w) = weak.upgrade() else { return };
        let mut log = log.borrow_mut();
        let (restarted, added) = log.read();
        if restarted || added > 0 {
            let from = if restarted { 0 } else { log.lines.len() - added };
            show(&w, &mut log, &model, from);
        }
    });
    window.run()
}
