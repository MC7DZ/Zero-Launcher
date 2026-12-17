// First-launch appearance pick.
//
// This runs as the very first thing in `.setup()` (lib.rs), before the
// install/shortcut step, before AppState loads settings and before the
// frontend starts.
//
// On the FIRST launch ever (no settings.json and no first_look.json) it
// randomly picks an accent colour and a background animation type and stores
// them in `first_look.json` - NOT in settings.json. settings.json keeps the
// real defaults until the user chooses something themselves:
//
//   * `get_settings` overlays the pick on the defaults while the user has not
//     chosen that setting, so the app (and the splash) opens with it.
//   * `save_settings` compares what the frontend sends with the pick: if it
//     differs, the user chose it manually -> the value is written to
//     settings.json and the pick is retired for that setting. If it is the
//     same, the user did not touch it -> settings.json keeps the default.
//   * "Reset all settings" restores the real defaults and retires the pick.
//
// Existing installs (settings.json already there) never get a pick.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, Once};

use serde::{Deserialize, Serialize};

use crate::models::LauncherSettings;

const FIRST_LAUNCH_ANIMATIONS: [&str; 5] =
    ["Starfield", "Waves", "Particles", "Fireflies", "Build Plate"];

const FIRST_LAUNCH_ACCENTS: [&str; 12] = [
    "#00D2FF", "#007FFF", "#38BDF8", "#2DD4BF", "#34D399", "#A3E635",
    "#FFD700", "#FB923C", "#F87171", "#F472B6", "#C084FC", "#A78BFA",
];

#[derive(Clone, Debug, Serialize)]
pub struct BootAppearance {
    pub accent: String,
    pub animation: String,
    /// True only on the launch that actually made the pick.
    pub first_launch: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct LookFile {
    accent: String,
    animation: String,
    /// The user picked an accent themselves -> settings.json is the truth.
    #[serde(default)]
    accent_chosen: bool,
    #[serde(default)]
    animation_chosen: bool,
}

static LOOK: Mutex<Option<LookFile>> = Mutex::new(None);
static LOAD: Once = Once::new();
static JUST_PICKED: AtomicBool = AtomicBool::new(false);

/// Same folder `.setup()` uses for all launcher data.
/// Linux/macOS: ~/Zero Launcher   Windows: %APPDATA%/Zero Launcher
pub fn data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    let mut dir = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    #[cfg(not(target_os = "windows"))]
    let mut dir = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    dir.push("Zero Launcher");
    dir
}

fn look_path() -> PathBuf {
    data_dir().join("first_look.json")
}

fn random_u64() -> u64 {
    let mut h = RandomState::new().build_hasher();
    h.write_u64(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0),
    );
    h.finish()
}

fn pick<'a>(list: &'a [&'a str]) -> &'a str {
    list[(random_u64() % list.len() as u64) as usize]
}

fn lock() -> std::sync::MutexGuard<'static, Option<LookFile>> {
    LOOK.lock().unwrap_or_else(|e| e.into_inner())
}

fn persist(look: &LookFile) {
    if let Ok(data) = serde_json::to_string_pretty(look) {
        let _ = std::fs::create_dir_all(data_dir());
        let _ = std::fs::write(look_path(), data);
    }
}

/// Loads (or, on the very first launch, creates) the pick. Runs once.
fn ensure_loaded() {
    LOAD.call_once(|| {
        let mut slot = lock();
        if let Ok(raw) = std::fs::read_to_string(look_path()) {
            *slot = serde_json::from_str::<LookFile>(&raw).ok();
            return;
        }
        // Existing install (settings already saved): no pick, ever.
        if data_dir().join("settings.json").exists() {
            return;
        }
        let look = LookFile {
            accent: pick(&FIRST_LAUNCH_ACCENTS).to_string(),
            animation: pick(&FIRST_LAUNCH_ANIMATIONS).to_string(),
            accent_chosen: false,
            animation_chosen: false,
        };
        persist(&look);
        JUST_PICKED.store(true, Ordering::SeqCst);
        *slot = Some(look);
    });
}

fn saved_value(key: &str, fallback: &str) -> String {
    std::fs::read_to_string(data_dir().join("settings.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get(key).and_then(|x| x.as_str()).map(str::to_string))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

/// What the app opens with right now (pick while not chosen, else settings.json).
pub fn get() -> BootAppearance {
    ensure_loaded();
    let defaults = LauncherSettings::default();
    let look = lock().clone();
    let (accent, animation) = match look {
        Some(l) => (
            if l.accent_chosen { saved_value("accent_color", &defaults.accent_color) } else { l.accent },
            if l.animation_chosen {
                saved_value("background_animation_style", &defaults.background_animation_style)
            } else {
                l.animation
            },
        ),
        None => (
            saved_value("accent_color", &defaults.accent_color),
            saved_value("background_animation_style", &defaults.background_animation_style),
        ),
    };
    BootAppearance { accent, animation, first_launch: JUST_PICKED.load(Ordering::SeqCst) }
}

/// `get_settings`: show the pick on top of the defaults while it is not chosen.
pub fn overlay(settings: &mut LauncherSettings) {
    ensure_loaded();
    if let Some(l) = lock().as_ref() {
        if !l.accent_chosen {
            settings.accent_color = l.accent.clone();
        }
        if !l.animation_chosen {
            settings.background_animation_style = l.animation.clone();
        }
    }
}

/// `save_settings`: decide, per setting, whether the user chose it manually.
/// `current` is the in-memory (= on-disk) settings, which still hold defaults.
pub fn on_save(incoming: &mut LauncherSettings, current: &LauncherSettings) {
    ensure_loaded();
    let mut guard = lock();
    let Some(l) = guard.as_mut() else { return };
    let mut changed = false;

    if !l.accent_chosen {
        if incoming.accent_color.eq_ignore_ascii_case(&l.accent) {
            incoming.accent_color = current.accent_color.clone(); // untouched -> default
        } else {
            l.accent_chosen = true; // the user picked one -> keep their value
            changed = true;
        }
    }
    if !l.animation_chosen {
        if incoming.background_animation_style == l.animation {
            incoming.background_animation_style = current.background_animation_style.clone();
        } else {
            l.animation_chosen = true;
            changed = true;
        }
    }
    if changed {
        persist(l);
    }
}

/// "Reset all settings": real defaults from now on, the pick is retired.
pub fn retire() {
    ensure_loaded();
    let mut guard = lock();
    if let Some(l) = guard.as_mut() {
        l.accent_chosen = true;
        l.animation_chosen = true;
        persist(l);
    }
}

/// Called by the splash screen at first paint, before any settings load.
#[tauri::command]
pub fn get_boot_appearance() -> BootAppearance {
    get()
}
