//! Self-update system.
//!
//! Reads a small JSON manifest hosted on GitHub (raw.githubusercontent.com
//! works well for this — it's just a plain file in your repo) that lists the
//! latest version + download link per OS. If the manifest's version is newer
//! than the version currently running, the frontend offers to download and
//! install it.
//!
//! ── Manifest format ─────────────────────────────────────────────────────
//! Host a `version.json` file (name doesn't matter) in a GitHub repo with
//! this shape:
//!
//! ```json
//! {
//!   "windows": {
//!     "version": "1.3.0",
//!     "url": "https://github.com/you/repo/releases/download/v1.3.0/ZeroLauncher-Setup.exe",
//!     "size_mb": 45.2,
//!     "changelog": ["Fixed crash on launch", "Faster mod downloads"]
//!   },
//!   "linux": {
//!     "version": "1.3.0",
//!     "url": "https://github.com/you/repo/releases/download/v1.3.0/ZeroLauncher.AppImage",
//!     "size_mb": 48.7,
//!     "changelog": ["Fixed crash on launch", "Faster mod downloads"]
//!   }
//! }
//! ```
//!
//! `size_mb` is only used for the "(45.2 MB)" text in the update prompt —
//! it's fine to leave it out or slightly wrong.
//!
//! Preferred changelog format: a top-level `logs` map of version -> bullets.
//! If the user is several versions behind, every version newer than theirs
//! is listed (newest first):
//!
//! ```json
//! "logs": {
//!   "2.2.10": ["add new stuff"],
//!   "2.2.9":  ["fix bugs on windows", "improve desktop shortcut launching ui"]
//! }
//! ```
//!
//! The older per-OS `changelog` array still works as a fallback when `logs`
//! has nothing for the missing versions.
//!
//! ── Forced full downloads ───────────────────────────────────────────────
//! On Linux (AppImage) the update is normally a zsync delta, using
//! `<url>.zsync` uploaded next to the AppImage in the release. List a version
//! in the top-level `force` array to make everyone updating from below it
//! download the whole AppImage instead:
//!
//! ```json
//! "force": ["2.3.1"]
//! ```
//!
//! `changelog` is optional too. Give it a short list of plain-text bullet
//! points describing what's new in that version — the update prompt shows
//! them under a "What's new" heading. Leave it out (or empty) and the
//! prompt just skips that section.
//!
//! Then set [`MANIFEST_URL`] below to the *raw* URL of that file, e.g.
//! `https://raw.githubusercontent.com/you/repo/main/version.json`.
//! That's the only line you need to edit to point this at your repo.

use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::zsync;
use crate::logger;
use crate::network;
use crate::state::AppState;

/// Source tag used for every log line this module writes, so the log
/// viewer/`latest.log` can be filtered down to just update activity.
/// (Network-layer detail — which protocol/attempt/error — is logged under
/// the "Network" source by `network::send`; this tag covers the
/// update-system-specific steps around it.)
const LOG_SOURCE: &str = "Updater";

/// ── EDIT ME ──────────────────────────────────────────────────────────────
/// Raw URL of the JSON manifest described above. Use the "raw" GitHub URL
/// (raw.githubusercontent.com), not the normal github.com page URL.
const MANIFEST_URL: &str =
    "https://raw.githubusercontent.com/MC7DZ/ZeroLauncher-Updates/main/version.json";
/// ─────────────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct OsUpdateEntry {
    version: String,
    url: String,
    #[serde(default)]
    size_mb: Option<f64>,
    /// Short plain-text bullet points describing what changed in this
    /// version. Optional — an absent or empty list just means the update
    /// prompt won't show a "What's new" section.
    #[serde(default)]
    changelog: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateManifest {
    windows: Option<OsUpdateEntry>,
    linux: Option<OsUpdateEntry>,
    /// Per-version changelogs: `{ "2.2.10": ["..."], "2.2.9": ["..."] }`.
    /// When the user is several versions behind, every version newer than
    /// the one they're running is shown (newest first).
    #[serde(default)]
    logs: std::collections::HashMap<String, Vec<String>>,
    /// Versions that require a full download when updating across them.
    #[serde(default)]
    force: Vec<String>,
}

/// One version's worth of changelog bullets.
#[derive(Debug, Serialize, Clone)]
pub struct ChangelogEntry {
    pub version: String,
    pub notes: Vec<String>,
}

/// All versions and their changelogs from the update manifest.
#[derive(Debug, Serialize, Clone)]
pub struct AllChangelogsResponse {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub entries: Vec<ChangelogEntry>,
}

/// What the frontend gets back when an update is available.
#[derive(Debug, Serialize, Clone)]
pub struct UpdateAvailable {
    pub version: String,
    pub url: String,
    pub size_mb: Option<f64>,
    pub changelog: Vec<String>,
    /// Changelogs for every version newer than the running one, newest
    /// first (from the manifest's top-level `logs` map).
    pub changelogs: Vec<ChangelogEntry>,
    /// Download the whole file instead of a zsync delta.
    pub full: bool,
}

#[derive(Debug, Clone, Serialize)]
struct UpdateProgress {
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
}

/// Very small semver-ish comparator: splits on '.', compares numeric parts
/// left to right, missing parts treated as 0. Good enough for "1.2.0" style
/// versions; non-numeric parts (e.g. "1.2.0-beta") compare that segment as
/// 0 rather than failing outright.
fn parse_version(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches('v')
        .split('.')
        .map(|part| {
            part.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u64>()
                .unwrap_or(0)
        })
        .collect()
}

fn cmp_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let x = parse_version(a);
    let y = parse_version(b);
    for i in 0..x.len().max(y.len()) {
        let xv = x.get(i).copied().unwrap_or(0);
        let yv = y.get(i).copied().unwrap_or(0);
        if xv != yv {
            return xv.cmp(&yv);
        }
    }
    std::cmp::Ordering::Equal
}

fn version_is_newer(remote: &str, current: &str) -> bool {
    cmp_versions(remote, current) == std::cmp::Ordering::Greater
}

/// Every changelog version newer than `current`, newest first, with empty
/// entries dropped.
fn missing_changelogs(
    logs: &std::collections::HashMap<String, Vec<String>>,
    current: &str,
) -> Vec<ChangelogEntry> {
    let mut out: Vec<ChangelogEntry> = logs
        .iter()
        .filter(|(v, _)| version_is_newer(v, current))
        .map(|(v, notes)| ChangelogEntry {
            version: v.trim_start_matches('v').to_string(),
            notes: notes.iter().filter(|n| !n.trim().is_empty()).cloned().collect(),
        })
        .filter(|e| !e.notes.is_empty())
        .collect();
    out.sort_by(|a, b| cmp_versions(&b.version, &a.version));
    out
}

fn current_os_key() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

async fn fetch_manifest(
    app: &AppHandle,
    state: &State<'_, AppState>,
    label: &str,
) -> Result<UpdateManifest, String> {
    let resp = network::send(app, state, label, |client| {
        client
            .get(MANIFEST_URL)
            .header("User-Agent", "ZeroLauncher-Updater")
    })
    .await
    .map_err(|e| format!("Unable to reach the update server. {e}"))?;

    let status = resp.status();
    let headers = resp.headers().clone();
    let body_text = resp.text().await.unwrap_or_default();

    if !status.is_success() {
        // Log everything we have about the failing response — status,
        // relevant headers, and the raw body (truncated so a misbehaving
        // server can't flood the log) — so a "server returned an error"
        // failure is fully diagnosable from latest.log without having to
        // reproduce it.
        let content_type = headers
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("unknown");
        let body_snippet: String = body_text.chars().take(2000).collect();
        logger::error(
            app,
            state,
            LOG_SOURCE,
            &format!(
                "Manifest fetch returned HTTP {status} (content-type: {content_type}, body {} bytes): {}",
                body_text.len(),
                if body_snippet.is_empty() { "<empty body>" } else { &body_snippet },
            ),
        );
        return Err(format!(
            "Update server returned HTTP {status}. {}",
            if body_snippet.is_empty() {
                "No response body.".to_string()
            } else {
                format!("Response: {body_snippet}")
            }
        ));
    }

    logger::debug(
        app,
        state,
        LOG_SOURCE,
        &format!("Manifest body ({} bytes): {}", body_text.len(), body_text.chars().take(4000).collect::<String>()),
    );

    serde_json::from_str(&body_text).map_err(|e| {
        let body_snippet: String = body_text.chars().take(2000).collect();
        let msg = format!(
            "Update manifest was not valid JSON: {e}. Raw body ({} bytes): {}",
            body_text.len(),
            if body_snippet.is_empty() { "<empty body>" } else { &body_snippet },
        );
        logger::error(app, state, LOG_SOURCE, &msg);
        format!("Update manifest was not valid JSON: {e}")
    })
}

/// Check the manifest for a newer version than the one currently running.
/// Returns `Ok(None)` (not an error) if there's no manifest entry for this
/// OS, or the manifest version isn't newer — the frontend just does nothing
/// in that case. Network/parse failures ARE returned as `Err` so callers
/// can choose to ignore them quietly on a background startup check.
#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<UpdateAvailable>, String> {
    let current_version = env!("CARGO_PKG_VERSION");
    let os_key = current_os_key();
    logger::info(
        &app,
        &state,
        LOG_SOURCE,
        &format!("Checking for updates (running {current_version}, os={os_key})"),
    );

    let manifest = fetch_manifest(&app, &state, "Update manifest fetch").await?;

    let entry = match os_key {
        "windows" => manifest.windows,
        _ => manifest.linux,
    };
    let Some(entry) = entry else {
        logger::info(
            &app,
            &state,
            LOG_SOURCE,
            &format!("Manifest has no entry for os={os_key}; nothing to update"),
        );
        return Ok(None);
    };

    if version_is_newer(&entry.version, current_version) {
        logger::info(
            &app,
            &state,
            LOG_SOURCE,
            &format!("Update available: {current_version} -> {}", entry.version),
        );
        // Forced if any listed version is in (current, latest].
        let full = manifest.force.iter().any(|v| {
            version_is_newer(v, current_version) && !version_is_newer(v, &entry.version)
        });
        Ok(Some(UpdateAvailable {
            full,
            version: entry.version,
            url: entry.url,
            size_mb: entry.size_mb,
            changelog: entry.changelog,
            changelogs: missing_changelogs(&manifest.logs, current_version),
        }))
    } else {
        logger::info(
            &app,
            &state,
            LOG_SOURCE,
            &format!(
                "Already up to date (running {current_version}, manifest has {})",
                entry.version
            ),
        );
        Ok(None)
    }
}

/// Fetch all version changelogs from the update manifest, sorted newest first.
#[tauri::command]
pub async fn get_all_changelogs(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AllChangelogsResponse, String> {
    let current_version = env!("CARGO_PKG_VERSION").trim_start_matches('v').to_string();
    let os_key = current_os_key();
    let manifest = fetch_manifest(&app, &state, "Changelog manifest fetch").await?;

    let mut entries: Vec<ChangelogEntry> = manifest
        .logs
        .iter()
        .map(|(v, notes)| ChangelogEntry {
            version: v.trim().trim_start_matches('v').to_string(),
            notes: notes.iter().filter(|n| !n.trim().is_empty()).cloned().collect(),
        })
        .filter(|e| !e.notes.is_empty())
        .collect();

    let os_entry = match os_key {
        "windows" => manifest.windows,
        _ => manifest.linux,
    };
    let latest_version = os_entry
        .as_ref()
        .map(|e| e.version.trim().trim_start_matches('v').to_string());

    if let Some(entry) = os_entry {
        let ver = entry.version.trim().trim_start_matches('v').to_string();
        let notes: Vec<String> = entry
            .changelog
            .into_iter()
            .filter(|n| !n.trim().is_empty())
            .collect();
        if !notes.is_empty() && !entries.iter().any(|e| cmp_versions(&e.version, &ver) == std::cmp::Ordering::Equal) {
            entries.push(ChangelogEntry { version: ver, notes });
        }
    }

    entries.sort_by(|a, b| cmp_versions(&b.version, &a.version));

    Ok(AllChangelogsResponse {
        current_version,
        latest_version: latest_version.or_else(|| entries.first().map(|e| e.version.clone())),
        entries,
    })
}

/// Download the update file to `<data_dir>/updates/`, emitting
/// `update-download-progress` events as it goes. Returns the path to the
/// downloaded file so the frontend can pass it to [`install_update`].
#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    full: Option<bool>,
    delta_only: Option<bool>,
) -> Result<String, String> {
    // Background updates: zsync on Linux AppImage, resumable download on Windows.
    if delta_only.unwrap_or(false) {
        if !cfg!(target_os = "windows") {
            let old = std::env::var_os("APPIMAGE").map(PathBuf::from);
            return match old {
                Some(old) if cfg!(target_os = "linux") && !full.unwrap_or(false) => {
                    zsync_download(&app, &state, &url, &old).await.map_err(|e| {
                        logger::info(&app, &state, LOG_SOURCE, &format!("Background delta update failed: {e}"));
                        e
                    })
                }
                _ => Err("Background update not possible here".to_string()),
            };
        }
    }

    // Delta updates only work for an AppImage, which gives us the old file.
    if cfg!(target_os = "linux") && !full.unwrap_or(false) {
        if let Some(old) = std::env::var_os("APPIMAGE").map(PathBuf::from) {
            match zsync_download(&app, &state, &url, &old).await {
                Ok(path) => return Ok(path),
                Err(e) => logger::info(
                    &app,
                    &state,
                    LOG_SOURCE,
                    &format!("Delta update not possible ({e}); downloading the full file"),
                ),
            }
        }
    }

    let updates_dir = state.data_dir.join("updates");
    std::fs::create_dir_all(&updates_dir).map_err(|e| {
        let msg = format!("Failed to create updates folder: {e}");
        logger::error(&app, &state, LOG_SOURCE, &msg);
        msg
    })?;

    let file_name = url
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(if cfg!(target_os = "windows") {
            "ZeroLauncher-Update.exe"
        } else {
            "ZeroLauncher-Update.AppImage"
        });
    let dest_path = updates_dir.join(file_name);
    // Downloaded into a `.part` sidecar and only renamed to the real name on
    // success, so a half-downloaded file is never mistaken for a complete
    // one (e.g. by `install_update`'s `is_file()` check after a crash mid-
    // download). Also doubles as the resume checkpoint: if this file exists
    // from a previous failed attempt, we pick up where it left off instead
    // of re-downloading bytes we already have — the main thing that helps
    // on slow/unstable connections, where restarting from zero on every
    // interruption can mean the download never finishes.
    let url_key = {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        url.hash(&mut h);
        h.finish()
    };
    let part_path = updates_dir.join(format!("{file_name}.{url_key:x}.part"));

    let already_have: u64 = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);

    logger::info(
        &app,
        &state,
        LOG_SOURCE,
        &format!(
            "Starting download: {url} -> {}{}",
            dest_path.display(),
            if already_have > 0 {
                format!(" (resuming from {:.1} MB)", already_have as f64 / 1_048_576.0)
            } else {
                String::new()
            }
        ),
    );

    let response = network::send(&app, &state, "Update download", |client| {
        let req = client.get(&url).header("User-Agent", "ZeroLauncher-Updater");
        if already_have > 0 {
            req.header("Range", format!("bytes={already_have}-"))
        } else {
            req
        }
    })
    .await
    .map_err(|e| format!("Unable to reach the download server. {e}"))?;

    let status = response.status();
    // A server that doesn't support Range requests replies 200 (whole file)
    // even though we asked for a range — in that case our partial bytes
    // don't line up with what's coming, so start over instead of corrupting
    // the file by appending mismatched data.
    let resuming = already_have > 0 && status.as_u16() == 206;
    if already_have > 0 && !resuming {
        logger::debug(
            &app,
            &state,
            LOG_SOURCE,
            &format!("Server returned HTTP {status} for a range request; restarting download from 0"),
        );
        let _ = std::fs::remove_file(&part_path);
    }
    let already_have = if resuming { already_have } else { 0 };

    if !status.is_success() && status.as_u16() != 206 {
        let headers = response.headers().clone();
        let body_text = response.text().await.unwrap_or_default();
        let content_type = headers
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("unknown");
        let body_snippet: String = body_text.chars().take(2000).collect();
        logger::error(
            &app,
            &state,
            LOG_SOURCE,
            &format!(
                "Download start returned HTTP {status} for {url} (content-type: {content_type}, body {} bytes): {}",
                body_text.len(),
                if body_snippet.is_empty() { "<empty body>" } else { &body_snippet },
            ),
        );
        return Err(format!(
            "Download server returned HTTP {status}. {}",
            if body_snippet.is_empty() {
                "No response body.".to_string()
            } else {
                format!("Response: {body_snippet}")
            }
        ));
    }

    // On a 206 (partial content) response, Content-Length is only the size
    // of the *remaining* bytes — add back what we already have on disk to
    // get the true total for progress reporting.
    let total_bytes = response.content_length().map(|remaining| remaining + already_have);
    logger::info(
        &app,
        &state,
        LOG_SOURCE,
        &match total_bytes {
            Some(t) => format!("Download size: {:.1} MB", t as f64 / 1_048_576.0),
            None => "Download size: unknown (no Content-Length header)".to_string(),
        },
    );
    let mut downloaded_bytes: u64 = already_have;
    // Logged at 10% increments (in addition to the UI's continuous
    // `update-download-progress` events) so a stalled/slow download shows
    // up clearly in latest.log without flooding it every chunk.
    let mut last_logged_decile: u64 = if let Some(t) = total_bytes.filter(|t| *t > 0) {
        downloaded_bytes * 10 / t
    } else {
        0
    };
    // The UI progress bar only needs updates a few times a second, not on
    // every TCP chunk — on a fast connection that chunk loop can run
    // thousands of times a second, and firing an IPC event every time just
    // burns CPU on both sides for no visible benefit. Emit at most ~15/sec.
    let mut last_progress_emit = std::time::Instant::now();
    const PROGRESS_EMIT_INTERVAL: std::time::Duration = std::time::Duration::from_millis(66);

    // Buffered so each incoming chunk doesn't force its own write() syscall
    // — chunks get batched into fewer, larger disk writes instead.
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(resuming)
        .write(true)
        .truncate(!resuming)
        .open(&part_path)
        .map_err(|e| {
            let msg = format!("Failed to create update file: {e}");
            logger::error(&app, &state, LOG_SOURCE, &msg);
            msg
        })?;
    let mut file = std::io::BufWriter::with_capacity(256 * 1024, file);

    let mut response = response;
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => {
                let _ = file.flush();
                logger::error(
                    &app,
                    &state,
                    LOG_SOURCE,
                    &format!(
                        "Download interrupted after {:.1} MB: {e}. Partial file kept at {} for resume on retry.",
                        downloaded_bytes as f64 / 1_048_576.0,
                        part_path.display(),
                    ),
                );
                return Err(format!("Download interrupted: {e}"));
            }
        };
        file.write_all(&chunk).map_err(|e| {
            let msg = format!("Failed to write update file: {e}");
            logger::error(&app, &state, LOG_SOURCE, &msg);
            msg
        })?;
        downloaded_bytes += chunk.len() as u64;

        if let Some(total) = total_bytes.filter(|t| *t > 0) {
            let decile = (downloaded_bytes * 10 / total).min(10);
            if decile > last_logged_decile {
                last_logged_decile = decile;
                logger::debug(
                    &app,
                    &state,
                    LOG_SOURCE,
                    &format!(
                        "Downloaded {:.1}/{:.1} MB ({}%)",
                        downloaded_bytes as f64 / 1_048_576.0,
                        total as f64 / 1_048_576.0,
                        decile * 10,
                    ),
                );
            }
        }

        if last_progress_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            last_progress_emit = std::time::Instant::now();
            let _ = app.emit(
                "update-download-progress",
                UpdateProgress {
                    downloaded_bytes,
                    total_bytes,
                },
            );
        }
    }

    file.flush().map_err(|e| {
        let msg = format!("Failed to flush update file: {e}");
        logger::error(&app, &state, LOG_SOURCE, &msg);
        msg
    })?;
    drop(file);

    // Always emit one final, exact progress update — the throttling above
    // can otherwise leave the UI stuck a few percent short of 100%.
    let _ = app.emit(
        "update-download-progress",
        UpdateProgress {
            downloaded_bytes,
            total_bytes,
        },
    );

    std::fs::rename(&part_path, &dest_path).map_err(|e| {
        let msg = format!("Failed to finalize downloaded update file: {e}");
        logger::error(&app, &state, LOG_SOURCE, &msg);
        msg
    })?;

    logger::info(
        &app,
        &state,
        LOG_SOURCE,
        &format!(
            "Download complete: {:.1} MB written to {}",
            downloaded_bytes as f64 / 1_048_576.0,
            dest_path.display()
        ),
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&dest_path)
            .map_err(|e| {
                let msg = format!("Failed to read update file: {e}");
                logger::error(&app, &state, LOG_SOURCE, &msg);
                msg
            })?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&dest_path, perms).map_err(|e| {
            let msg = format!("Failed to make update file executable: {e}");
            logger::error(&app, &state, LOG_SOURCE, &msg);
            msg
        })?;
        logger::debug(&app, &state, LOG_SOURCE, "Marked downloaded update file executable");
    }

    Ok(dest_path.to_string_lossy().to_string())
}

async fn fetch(
    app: &AppHandle,
    state: &State<'_, AppState>,
    url: &str,
    range: Option<(usize, usize)>,
) -> Result<reqwest::Response, String> {
    let resp = network::send(app, state, "Delta update download", |client| {
        let req = client.get(url).header("User-Agent", "ZeroLauncher-Updater");
        match range {
            Some((start, end)) => req.header("Range", format!("bytes={start}-{}", end - 1)),
            None => req,
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    let expected = if range.is_some() { 206 } else { 200 };
    if resp.status().as_u16() != expected {
        return Err(format!("HTTP {} for {url}", resp.status()));
    }
    Ok(resp)
}

/// One line for the update card's file list (and the launcher log).
fn step(app: &AppHandle, state: &State<'_, AppState>, text: String) {
    logger::info(app, state, LOG_SOURCE, &text);
    let _ = app.emit("update-log", text);
}

/// Rebuild the new AppImage from the old one plus the changed blocks only.
async fn zsync_download(
    app: &AppHandle,
    state: &State<'_, AppState>,
    url: &str,
    old_path: &Path,
) -> Result<String, String> {
    step(app, state, "Getting the zsync file".into());
    let control_url = format!("{url}.zsync");
    let bytes = fetch(app, state, &control_url, None)
        .await?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;
    let control = zsync::parse(&bytes)?;

    step(app, state, "Comparing with your version".into());
    let old_path = old_path.to_path_buf();
    let (control, old, found) = tauri::async_runtime::spawn_blocking(move || {
        let mut old = std::fs::read(&old_path).map_err(|e| format!("can't read old AppImage: {e}"))?;
        let found = zsync::find_blocks(&control, &mut old);
        Ok::<_, String>((control, old, found))
    })
    .await
    .map_err(|e| e.to_string())??;

    let ranges = zsync::missing_ranges(&control, &found);
    let total: usize = ranges.iter().map(|(s, e)| e - s).sum();
    step(
        app,
        state,
        format!(
            "Downloading {:.1} of {:.1} MB",
            total as f64 / 1_048_576.0,
            control.length as f64 / 1_048_576.0
        ),
    );

    // Start from the reused blocks, then fill the gaps from the server.
    let mut new = vec![0u8; control.length];
    for (i, source) in found.iter().enumerate() {
        if let Some(from) = *source {
            let to = i * control.block_size;
            let n = control.block_size.min(control.length - to);
            new[to..to + n].copy_from_slice(&old[from..from + n]);
        }
    }
    drop(old);

    let mut done = 0u64;
    let parts = ranges.len();
    for (n, (start, end)) in ranges.into_iter().enumerate() {
        step(app, state, format!("Part {}/{parts}: {:.1} MB", n + 1, (end - start) as f64 / 1_048_576.0));
        let mut resp = fetch(app, state, url, Some((start, end))).await?;
        let mut at = start;
        while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
            let next = at + chunk.len();
            if next > end {
                return Err("server sent too much data".into());
            }
            new[at..next].copy_from_slice(&chunk);
            at = next;
            done += chunk.len() as u64;
            let _ = app.emit(
                "update-download-progress",
                UpdateProgress { downloaded_bytes: done, total_bytes: Some(total as u64) },
            );
        }
        if at != end {
            return Err("download ended early".into());
        }
    }

    step(app, state, "Checking the new file".into());
    let hash: String = Sha1::digest(&new).iter().map(|b| format!("{b:02x}")).collect();
    if hash != control.sha1 {
        return Err("rebuilt file failed the SHA-1 check".into());
    }

    let dir = state.data_dir.join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = url.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or("ZeroLauncher-Update.AppImage");
    let dest = dir.join(name);
    std::fs::write(&dest, &new).map_err(|e| format!("can't save update: {e}"))?;
    Ok(dest.to_string_lossy().to_string())
}

/// Opens the system file manager at the folder containing the currently
/// running exe/AppImage. Used by the "you can grab the exe/AppImage from
/// here and scan it yourself" trust note in the update window, so people
/// who don't trust the launcher can find the actual file to run through
/// VirusTotal themselves.
#[tauri::command]
pub fn open_current_exe_folder(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let current_exe = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
        .ok_or_else(|| "Failed to locate the running executable.".to_string())?;

    let dir = current_exe
        .parent()
        .ok_or_else(|| "Failed to locate the executable's folder.".to_string())?;

    logger::debug(
        &app,
        &state,
        LOG_SOURCE,
        &format!("Opening file manager at {}", dir.display()),
    );
    crate::commands::open_folder_in_file_manager(dir)
}

struct Staged {
    exe: PathBuf,
    version: String,
    pending: Option<PathBuf>,
}

static STAGED: Mutex<Option<Staged>> = Mutex::new(None);
#[cfg(target_os = "windows")]
static HELPER_SPAWNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

const MARKER: &str = "pending-update.txt";
const HELPER_FLAG: &str = "--apply-update";

pub fn update_is_staged() -> bool {
    STAGED.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

#[tauri::command]
pub fn staged_update() -> Option<String> {
    STAGED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|s| s.version.clone())
}

fn running_exe() -> Result<PathBuf, String> {
    std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
        .ok_or_else(|| "Failed to locate the running executable.".to_string())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

pub fn cleanup_old_executable(data_dir: &Path) {
    if let Ok(exe) = running_exe() {
        let _ = std::fs::remove_file(with_suffix(&exe, ".old"));
        let _ = std::fs::remove_file(with_suffix(&exe, ".new"));
    }
    let updates_dir = data_dir.join("updates");
    if let Ok(entries) = std::fs::read_dir(&updates_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with("ZeroLauncher-Updater") && name_str.ends_with(".exe") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

fn is_busy_for_update_restart(state: &AppState) -> bool {
    let game_running = state
        .running_instances
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .any(|info| info.running);
    if game_running {
        return true;
    }
    if state.active_downloads.load(std::sync::atomic::Ordering::SeqCst) > 0 {
        return true;
    }
    if !state
        .install_controls
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_empty()
    {
        return true;
    }
    let active_generic = state
        .generic_cancels
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .any(|flag| !flag.load(std::sync::atomic::Ordering::Relaxed));
    if active_generic {
        return true;
    }
    false
}

fn replace_executable(downloaded: &Path, exe: &Path) -> Result<(), String> {
    if !downloaded.is_file() {
        return Err("Downloaded update file is missing.".to_string());
    }
    let new = with_suffix(exe, ".new");
    let old = with_suffix(exe, ".old");
    std::fs::copy(downloaded, &new).map_err(|e| format!("Failed to copy update: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)) {
            let _ = std::fs::remove_file(&new);
            return Err(format!("Failed to make update executable: {e}"));
        }
    }
    let _ = std::fs::remove_file(&old);
    if let Err(e) = std::fs::rename(exe, &old) {
        let _ = std::fs::remove_file(&new);
        return Err(format!("Failed to move old version aside: {e}"));
    }
    if let Err(e) = std::fs::rename(&new, exe) {
        let _ = std::fs::rename(&old, exe);
        let _ = std::fs::remove_file(&new);
        return Err(format!("Failed to put new version in place: {e}"));
    }
    let _ = std::fs::remove_file(downloaded);
    Ok(())
}

#[cfg(target_os = "windows")]
fn wait_for_pid_exit(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !handle.is_null() {
            let _ = WaitForSingleObject(handle, 30_000);
            CloseHandle(handle);
        } else {
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn wait_for_pid_exit(_pid: u32) {
    std::thread::sleep(std::time::Duration::from_millis(300));
}

pub fn maybe_run_update_helper() -> bool {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if !args.iter().any(|a| a == HELPER_FLAG) {
        return false;
    }

    let mut pid: Option<u32> = None;
    let mut target: Option<PathBuf> = None;
    let mut source: Option<PathBuf> = None;
    let mut marker: Option<PathBuf> = None;
    let mut reopen = false;

    let mut i = 1;
    while i < args.len() {
        let key = args[i].to_string_lossy();
        match key.as_ref() {
            "--pid" => {
                if let Some(val) = args.get(i + 1) {
                    pid = val.to_string_lossy().parse::<u32>().ok();
                    i += 1;
                }
            }
            "--target" => {
                if let Some(val) = args.get(i + 1) {
                    target = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            "--source" => {
                if let Some(val) = args.get(i + 1) {
                    source = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            "--marker" => {
                if let Some(val) = args.get(i + 1) {
                    marker = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            "--reopen" => {
                if let Some(val) = args.get(i + 1) {
                    reopen = val == "1" || val == "true";
                    i += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }

    if let Some(parent_pid) = pid {
        wait_for_pid_exit(parent_pid);
    }

    let (Some(target), Some(source)) = (target, source) else {
        return true;
    };

    let mut replaced = false;
    for attempt in 0..12 {
        match replace_executable(&source, &target) {
            Ok(()) => {
                replaced = true;
                break;
            }
            Err(_) if attempt < 11 => {
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            Err(_) => break,
        }
    }

    if let Some(m) = marker {
        let _ = std::fs::remove_file(m);
    }

    if replaced {
        let _ = std::fs::remove_file(with_suffix(&target, ".old"));
        if reopen {
            let _ = std::process::Command::new(&target).spawn();
        }
    } else {
        // Ensure the old version is in place if a partial move happened.
        if !target.exists() {
            let old = with_suffix(&target, ".old");
            if old.exists() {
                let _ = std::fs::rename(&old, &target);
            }
        }
        if reopen && target.exists() {
            let _ = std::process::Command::new(&target).spawn();
        }
    }

    true
}

#[cfg(target_os = "windows")]
fn spawn_windows_update_helper(
    data_dir: &Path,
    exe: &Path,
    downloaded: &Path,
    reopen: bool,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let current_exe =
        std::env::current_exe().map_err(|e| format!("Failed to locate running exe: {e}"))?;
    let updates_dir = data_dir.join("updates");
    std::fs::create_dir_all(&updates_dir)
        .map_err(|e| format!("Failed to create updates folder: {e}"))?;

    let primary_helper = updates_dir.join("ZeroLauncher-Updater.exe");
    let helper_exe = match std::fs::copy(&current_exe, &primary_helper) {
        Ok(_) => primary_helper,
        Err(_) => {
            let fallback = updates_dir.join(format!("ZeroLauncher-Updater-{}.exe", std::process::id()));
            std::fs::copy(&current_exe, &fallback)
                .map_err(|e| format!("Failed to prepare update helper: {e}"))?;
            fallback
        }
    };

    let marker = updates_dir.join(MARKER);
    let pid = std::process::id().to_string();

    let mut cmd = std::process::Command::new(&helper_exe);
    cmd.arg(HELPER_FLAG)
        .arg("--pid")
        .arg(pid)
        .arg("--target")
        .arg(exe)
        .arg("--source")
        .arg(downloaded)
        .arg("--marker")
        .arg(marker)
        .arg("--reopen")
        .arg(if reopen { "1" } else { "0" })
        .creation_flags(CREATE_NO_WINDOW);

    cmd.spawn()
        .map_err(|e| format!("Failed to start update helper: {e}"))?;
    Ok(())
}

pub fn apply_pending_update(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        if HELPER_SPAWNED.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let mut staged = STAGED.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = staged.as_mut() else { return };
        let Some(downloaded) = s.pending.take() else { return };
        let state = app.state::<AppState>();
        match spawn_windows_update_helper(&state.data_dir, &s.exe, &downloaded, false) {
            Ok(()) => {
                HELPER_SPAWNED.store(true, std::sync::atomic::Ordering::SeqCst);
                logger::info(
                    app,
                    &state,
                    LOG_SOURCE,
                    &format!("Started update helper for v{} (no reopen)", s.version),
                );
            }
            Err(e) => {
                s.pending = Some(downloaded);
                logger::error(app, &state, LOG_SOURCE, &format!("Helper launch failed: {e}"));
            }
        }
        return;
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut staged = STAGED.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = staged.as_mut() else { return };
        let Some(downloaded) = s.pending.take() else { return };
        let state = app.state::<AppState>();
        match replace_executable(&downloaded, &s.exe) {
            Ok(()) => {
                let _ = std::fs::remove_file(state.data_dir.join("updates").join(MARKER));
                logger::info(app, &state, LOG_SOURCE, &format!("Update {} installed", s.version));
            }
            Err(e) => {
                s.pending = Some(downloaded);
                logger::error(app, &state, LOG_SOURCE, &format!("Install failed: {e}"));
            }
        }
    }
}

#[tauri::command]
pub fn apply_staged_update(app: AppHandle, state: State<'_, AppState>) -> Result<bool, String> {
    if is_busy_for_update_restart(&state) {
        return Ok(false);
    }

    #[cfg(target_os = "windows")]
    {
        let mut staged = STAGED.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = staged.as_mut() else {
            return Ok(true);
        };
        let Some(downloaded) = s.pending.take() else {
            return Ok(true);
        };
        let exe = s.exe.clone();
        let version = s.version.clone();
        if let Err(e) = spawn_windows_update_helper(&state.data_dir, &exe, &downloaded, true) {
            s.pending = Some(downloaded);
            logger::error(&app, &state, LOG_SOURCE, &format!("Idle update helper failed: {e}"));
            return Err(e);
        }
        HELPER_SPAWNED.store(true, std::sync::atomic::Ordering::SeqCst);
        logger::info(
            &app,
            &state,
            LOG_SOURCE,
            &format!("User idle — closing launcher to apply v{version} and reopen"),
        );
        drop(staged);
        tauri_plugin_single_instance::destroy(&app);
        app.exit(0);
        Ok(true)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = state;
        apply_pending_update(&app);
        Ok(true)
    }
}

pub fn apply_leftover_update(app: &AppHandle, data_dir: &Path) {
    let marker = data_dir.join("updates").join(MARKER);
    let Ok(text) = std::fs::read_to_string(&marker) else { return };
    let _ = std::fs::remove_file(&marker);
    let Some((version, path)) = text.split_once('\n') else { return };
    let Ok(exe) = running_exe() else { return };
    if !version_is_newer(version, env!("CARGO_PKG_VERSION")) {
        return;
    }

    #[cfg(target_os = "windows")]
    {
        let downloaded = Path::new(path);
        if !downloaded.is_file() {
            return;
        }
        if spawn_windows_update_helper(data_dir, &exe, downloaded, true).is_ok() {
            HELPER_SPAWNED.store(true, std::sync::atomic::Ordering::SeqCst);
            tauri_plugin_single_instance::destroy(app);
            std::process::exit(0);
        }
        return;
    }

    #[cfg(not(target_os = "windows"))]
    {
        if replace_executable(Path::new(path), &exe).is_err() {
            return;
        }
        tauri_plugin_single_instance::destroy(app);
        if std::process::Command::new(&exe).args(std::env::args_os().skip(1)).spawn().is_ok() {
            std::process::exit(0);
        }
    }
}

#[tauri::command]
pub fn install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    downloaded_path: String,
    version: String,
) -> Result<(), String> {
    let downloaded = PathBuf::from(downloaded_path);
    if !downloaded.is_file() {
        return Err("Downloaded update file is missing.".to_string());
    }
    let exe = running_exe()?;
    let pending = if cfg!(target_os = "windows") {
        let marker = state.data_dir.join("updates").join(MARKER);
        std::fs::write(marker, format!("{version}\n{}", downloaded.display()))
            .map_err(|e| format!("Failed to save pending update: {e}"))?;
        Some(downloaded)
    } else {
        replace_executable(&downloaded, &exe).map_err(|e| {
            logger::error(&app, &state, LOG_SOURCE, &e);
            e
        })?;
        None
    };
    logger::info(&app, &state, LOG_SOURCE, &format!("Update {version} ready"));
    *STAGED.lock().unwrap_or_else(|e| e.into_inner()) = Some(Staged { exe, version, pending });
    Ok(())
}

#[tauri::command]
pub fn restart_into_update(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if is_busy_for_update_restart(&state) {
        return Err(
            "Cannot restart while a game is running or a download/install is in progress."
                .to_string(),
        );
    }

    #[cfg(target_os = "windows")]
    {
        let mut staged = STAGED.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = staged.as_mut() else {
            return Err("No update is waiting.".to_string());
        };
        let exe = s.exe.clone();
        if let Some(downloaded) = s.pending.take() {
            if let Err(e) = spawn_windows_update_helper(&state.data_dir, &exe, &downloaded, true) {
                s.pending = Some(downloaded);
                return Err(e);
            }
            HELPER_SPAWNED.store(true, std::sync::atomic::Ordering::SeqCst);
            drop(staged);
            tauri_plugin_single_instance::destroy(&app);
            app.exit(0);
            return Ok(());
        }
        drop(staged);
        tauri_plugin_single_instance::destroy(&app);
        std::process::Command::new(exe)
            .spawn()
            .map_err(|e| format!("Failed to restart: {e}"))?;
        app.exit(0);
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = state;
        apply_pending_update(&app);
        let exe = STAGED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|s| s.exe.clone())
            .ok_or_else(|| "No update is waiting.".to_string())?;
        tauri_plugin_single_instance::destroy(&app);
        std::process::Command::new(exe)
            .spawn()
            .map_err(|e| format!("Failed to restart: {e}"))?;
        app.exit(0);
        Ok(())
    }
}
