// Boot appearance: which accent colour + background animation the app opens
// with, so the startup splash (which has one variant per animation) can show
// the right one at first paint, before any settings load.
//
// Nothing is randomised: a fresh install uses the real defaults from
// `LauncherSettings::default()` (Build Plate + the default accent), and once
// the user chooses something it is saved to settings.json like any setting.
// This module only reports what settings.json holds (or the defaults when the
// file does not exist yet).

use std::path::PathBuf;

use serde::Serialize;

use crate::models::LauncherSettings;

#[derive(Clone, Debug, Serialize)]
pub struct BootAppearance {
    pub accent: String,
    pub animation: String,
    pub background_style: String,
}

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

fn saved_value(key: &str, fallback: &str) -> String {
    std::fs::read_to_string(data_dir().join("settings.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get(key).and_then(|x| x.as_str()).map(str::to_string))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

/// What the app opens with: settings.json values, or the defaults.
pub fn get() -> BootAppearance {
    let d = LauncherSettings::default();
    BootAppearance {
        accent: saved_value("accent_color", &d.accent_color),
        animation: saved_value("background_animation_style", &d.background_animation_style),
        background_style: saved_value("background_style", &d.background_style),
    }
}

/// Called by the splash screen at first paint, before any settings load.
#[tauri::command]
pub fn get_boot_appearance() -> BootAppearance {
    get()
}
