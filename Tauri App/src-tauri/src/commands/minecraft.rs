use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::Instant;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use crate::logger;
use crate::models::*;
use crate::state::AppState;

/// Internal panic payload used to unwind out of `install_with_progress`
/// when the user cancels an in-progress download. The library's
/// `ProgressReporter::report` has no return value, so this is the only
/// way to interrupt the (synchronous, blocking) install from inside the
/// progress callback.
pub(crate) const CANCEL_MARKER: &str = "__zerolauncher_download_cancelled__";

// ── Instance-named version folders ─────────────────────────────────────────
//
// By default `mc-launcher-core` names a loader install's `versions/<id>`
// folder after the loader itself (e.g. `fabric-loader-0.19.3-26.1`), which
// is meaningless once you have more than one instance. The functions below
// let a loader install's on-disk folder be renamed to match its instance's
// display name instead, and let a brand-new instance reuse (copy) another
// instance's already-downloaded files when it needs the exact same
// (minecraft_version, loader, loader_version) combo instead of downloading
// them again.
//
// Vanilla installs are deliberately left alone: their folder is just the
// Minecraft version itself (e.g. `1.21.1`), which is already meaningful,
// and every loader install's version json depends on that folder existing
// under its original name (`inheritsFrom`) — renaming it would break every
// modded instance built on top of it.

/// Turn a display name into a filesystem-safe version/folder id.
fn sanitize_instance_folder_name(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        "instance".to_string()
    } else {
        cleaned
    }
}

/// A folder name based on `base` that doesn't collide with anything already
/// under `versions_dir`, appending " (2)", " (3)", ... as needed.
/// `ignore` (if given) is a folder name allowed to "collide" — used when
/// renaming a folder that may already be sitting at the target name.
fn unique_version_folder_name(versions_dir: &Path, base: &str, ignore: Option<&str>) -> String {
    let mut candidate = base.to_string();
    let mut n = 2;
    loop {
        if Some(candidate.as_str()) == ignore || !versions_dir.join(&candidate).exists() {
            return candidate;
        }
        candidate = format!("{base} ({n})");
        n += 1;
    }
}

/// Rewrite a version json's `id` field (and its `jar` field, but only when
/// that field was self-referencing the old id — loader jsons that inherit
/// their jar from vanilla point `jar`/`inheritsFrom` at the *vanilla*
/// version and must stay untouched) to `new_id`, then rename the json/jar
/// files themselves from `<old_id>.*` to `<new_id>.*`.
fn repoint_version_json(dir: &Path, old_id: &str, new_id: &str) {
    let old_json = dir.join(format!("{old_id}.json"));
    let new_json = dir.join(format!("{new_id}.json"));
    if old_json.is_file() {
        if let Ok(contents) = std::fs::read_to_string(&old_json) {
            if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(&contents) {
                if let Some(obj) = parsed.as_object_mut() {
                    obj.insert("id".to_string(), serde_json::Value::String(new_id.to_string()));
                    if obj.get("jar").and_then(|v| v.as_str()) == Some(old_id) {
                        obj.insert("jar".to_string(), serde_json::Value::String(new_id.to_string()));
                    }
                }
                if let Ok(new_contents) = serde_json::to_string_pretty(&parsed) {
                    let _ = std::fs::write(&new_json, new_contents);
                }
            }
        }
        if old_json != new_json {
            let _ = std::fs::remove_file(&old_json);
        }
    }

    let old_jar = dir.join(format!("{old_id}.jar"));
    let new_jar = dir.join(format!("{new_id}.jar"));
    if old_jar.is_file() && old_jar != new_jar {
        let _ = std::fs::rename(&old_jar, &new_jar);
    }
}

/// Rename `versions/<old_id>` to `versions/<new_id>` in place, fixing up the
/// json/jar inside it. No-op if the ids match or the source doesn't exist.
fn rename_version_folder(versions_dir: &Path, old_id: &str, new_id: &str) -> std::io::Result<()> {
    if old_id == new_id {
        return Ok(());
    }
    let old_dir = versions_dir.join(old_id);
    if !old_dir.is_dir() {
        return Ok(());
    }
    let new_dir = versions_dir.join(new_id);
    std::fs::rename(&old_dir, &new_dir)?;
    repoint_version_json(&new_dir, old_id, new_id);
    Ok(())
}

/// Copy `versions/<src_id>` to `versions/<dst_id>` (used to reuse an
/// already-downloaded loader install for a new instance instead of
/// downloading it again), fixing up the copied json/jar.
fn copy_version_folder(versions_dir: &Path, src_id: &str, dst_id: &str) -> std::io::Result<()> {
    let src_dir = versions_dir.join(src_id);
    if !src_dir.is_dir() {
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "source version folder missing"));
    }
    let dst_dir = versions_dir.join(dst_id);
    copy_dir_recursive(&src_dir, &dst_dir)?;
    repoint_version_json(&dst_dir, src_id, dst_id);
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Fixed weight (in percentage points, summing to 100) given to each coarse
/// install stage. The installer never tells us the total task/byte count for
/// the whole run up front, so instead of one global "tasks done / tasks
/// started" ratio (which shrinks every time a new task starts and made the
/// old bar/ETA behave erratically), each stage gets its own fixed budget of
/// the overall bar and we track completion *within* that stage only.
fn stage_weight(stage: &mc_launcher_core::progress::InstallStage) -> f64 {
    use mc_launcher_core::progress::InstallStage as S;
    match stage {
        S::ResolveVersion => 2.0,
        S::DownloadLibraries => 25.0,
        S::DownloadAssets => 45.0,
        S::InstallRuntime => 15.0,
        S::ExtractNatives => 5.0,
        S::LoaderInstall => 6.0,
        S::Verify => 2.0,
    }
}

/// How many percentage points of `stage_weight` come *before* this stage,
/// i.e. the running total of every earlier stage's weight.
fn stage_offset(stage: &mc_launcher_core::progress::InstallStage) -> f64 {
    use mc_launcher_core::progress::InstallStage as S;
    let order = [
        S::ResolveVersion,
        S::DownloadLibraries,
        S::DownloadAssets,
        S::InstallRuntime,
        S::ExtractNatives,
        S::LoaderInstall,
        S::Verify,
    ];
    let mut offset = 0.0;
    for s in order.iter() {
        if s == stage {
            break;
        }
        offset += stage_weight(s);
    }
    offset
}

/// Best-effort overall completion estimate (0-100), monotonically
/// non-decreasing across a single install run.
///
/// Within the current stage we blend "tasks finished in this stage" with
/// how far the files *currently* in flight have gotten, then scale that
/// fraction into the stage's fixed slice of the overall bar (see
/// `stage_weight`). This keeps the bar moving at a believable, steady pace
/// instead of jumping around as new tasks are discovered.
///
/// `in_flight_frac_sum` is the sum of `received / total` across every file
/// currently downloading whose size is known (0 for files still waiting on
/// a `Content-Length`, and 0 overall if none of them have reported a size
/// yet) — with several files downloading at once, this is a sum rather
/// than a single file's fraction, so multiple large in-flight files each
/// still visibly nudge the bar instead of only the most recently-started
/// one mattering.
fn overall_percent(
    stage: &mc_launcher_core::progress::InstallStage,
    tasks_started: u64,
    tasks_done: u64,
    in_flight_frac_sum: f64,
) -> f64 {
    let weight = stage_weight(stage);
    let offset = stage_offset(stage);

    let stage_frac = if tasks_started == 0 {
        0.0
    } else {
        let base = tasks_done as f64 / tasks_started as f64;
        // Blend in-flight files' progress as a fraction of "one more task"
        // each, so large files (e.g. the client jar, a big mod loader
        // installer) still move the bar smoothly instead of sitting still
        // until they land.
        (base + (in_flight_frac_sum.max(0.0) / (tasks_started.max(tasks_done + 1)) as f64)).clamp(0.0, 1.0)
    };

    (offset + stage_frac * weight).clamp(0.0, 99.5)
}

/// Fetch the Mojang version manifest.
#[tauri::command]
pub async fn get_available_versions() -> Result<Vec<VersionInfo>, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let manifest: VersionManifest = client
        .get("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
        .send()
        .await
        .map_err(|e| format!("Failed to fetch versions: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Failed to parse versions: {e}"))?;

    Ok(manifest.versions)
}

/// List the loader versions available for a loader + Minecraft version,
/// newest first. Returns bare loader version strings (what the install
/// command accepts as `loader_version`). Fails when offline; the frontend
/// falls back to cached/installed versions in that case.
#[tauri::command]
pub async fn get_loader_versions(loader: String, minecraft_version: String) -> Result<Vec<String>, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let loader = loader.trim().to_lowercase();
    let mc = minecraft_version.trim().to_string();

    async fn get_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
        client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("Failed to fetch loader versions: {e}"))?
            .error_for_status()
            .map_err(|e| format!("Failed to fetch loader versions: {e}"))?
            .text()
            .await
            .map_err(|e| format!("Failed to read loader versions: {e}"))
    }

    fn maven_versions(xml: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut rest = xml;
        while let Some(i) = rest.find("<version>") {
            let after = &rest[i + 9..];
            if let Some(j) = after.find("</version>") {
                out.push(after[..j].trim().to_string());
                rest = &after[j + 10..];
            } else {
                break;
            }
        }
        out
    }

    match loader.as_str() {
        "fabric" | "quilt" => {
            let base = if loader == "fabric" {
                "https://meta.fabricmc.net/v2"
            } else {
                "https://meta.quiltmc.org/v3"
            };
            let url = if mc.is_empty() {
                format!("{base}/versions/loader")
            } else {
                format!("{base}/versions/loader/{mc}")
            };
            let text = get_text(&client, &url).await?;
            let json: serde_json::Value =
                serde_json::from_str(&text).map_err(|e| format!("Failed to parse loader versions: {e}"))?;
            let mut out = Vec::new();
            if let Some(arr) = json.as_array() {
                for item in arr {
                    let v = item
                        .get("loader")
                        .and_then(|l| l.get("version"))
                        .or_else(|| item.get("version"))
                        .and_then(|v| v.as_str());
                    if let Some(v) = v {
                        out.push(v.to_string());
                    }
                }
            }
            Ok(out)
        }
        "forge" => {
            let text = get_text(
                &client,
                "https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml",
            )
            .await?;
            let prefix = format!("{mc}-");
            let mut out: Vec<String> = maven_versions(&text)
                .into_iter()
                .filter(|v| v.starts_with(&prefix))
                .map(|v| v[prefix.len()..].to_string())
                .collect();
            out.reverse();
            Ok(out)
        }
        "neoforge" => {
            let text = get_text(
                &client,
                "https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml",
            )
            .await?;
            let prefix = if let Some(legacy) = mc.strip_prefix("1.") {
                let mut c = legacy.split('.');
                let rel = c.next().unwrap_or("");
                let patch = c.next().unwrap_or("0");
                format!("{rel}.{patch}.")
            } else {
                let mut c = mc.split('.');
                let y = c.next().unwrap_or("");
                let r = c.next().unwrap_or("");
                let p = c.next().unwrap_or("0");
                format!("{y}.{r}.{p}.")
            };
            let mut out: Vec<String> = maven_versions(&text)
                .into_iter()
                .filter(|v| v.starts_with(&prefix))
                .collect();
            out.reverse();
            Ok(out)
        }
        _ => Ok(Vec::new()),
    }
}

/// Check if a string looks like a real Minecraft version (e.g. 1.20.1, 24w40a, b1.7.3)
/// rather than a custom instance name (e.g. "Survival", "My Modpack").
pub fn is_likely_mc_version(s: &str) -> bool {
    let s = s.trim();
    if s.is_empty() {
        return false;
    }
    let first = match s.chars().next() {
        Some(c) => c,
        None => return false,
    };
    if first.is_ascii_digit() {
        return true;
    }
    if (first == 'a' || first == 'b' || first == 'c' || first == 'r') && s.len() > 1 {
        let Some(second) = s.chars().nth(1) else { return false };
        if second.is_ascii_digit() || second == 'd' || second == '.' {
            return true;
        }
    }
    false
}

/// Robust detection of loader and real Minecraft version from a version's JSON structure.
/// Inspects `mainClass`, `libraries`, `arguments`, raw contents, and `inheritsFrom`
/// rather than relying solely on the instance's folder name.
pub fn detect_version_info_from_json(
    parsed: &serde_json::Value,
    raw_contents: &str,
    folder_id: &str,
) -> (Option<String>, String) {
    let main_class = parsed.get("mainClass").and_then(|v| v.as_str()).unwrap_or("");
    let inherits_from = parsed.get("inheritsFrom").and_then(|v| v.as_str());
    let id_field = parsed.get("id").and_then(|v| v.as_str()).unwrap_or(folder_id);

    // 1. Detect loader
    let mut loader: Option<&'static str> = None;

    if main_class.contains("fabricmc") {
        loader = Some("fabric");
    } else if main_class.contains("quiltmc") {
        loader = Some("quilt");
    } else if main_class.contains("neoforged") {
        loader = Some("neoforge");
    } else if main_class.contains("minecraftforge") || main_class.contains("bootstraplauncher") {
        loader = Some("forge");
    }

    if loader.is_none() {
        if let Some(libs) = parsed.get("libraries").and_then(|v| v.as_array()) {
            for lib in libs {
                if let Some(name) = lib.get("name").and_then(|v| v.as_str()) {
                    if name.contains("net.fabricmc") {
                        loader = Some("fabric");
                        break;
                    } else if name.contains("org.quiltmc") {
                        loader = Some("quilt");
                        break;
                    } else if name.contains("net.neoforged") {
                        loader = Some("neoforge");
                        break;
                    } else if name.contains("net.minecraftforge") {
                        loader = Some("forge");
                        break;
                    }
                }
            }
        }
    }

    if loader.is_none() {
        let lower = raw_contents.to_lowercase();
        if lower.contains("fabricmc") {
            loader = Some("fabric");
        } else if lower.contains("quiltmc") {
            loader = Some("quilt");
        } else if lower.contains("neoforged") {
            loader = Some("neoforge");
        } else if lower.contains("minecraftforge") || lower.contains("forge-") {
            loader = Some("forge");
        }
    }

    if loader.is_none() {
        let lower_id = folder_id.to_lowercase();
        let lower_id_field = id_field.to_lowercase();
        let lower_inherits = inherits_from.map(|s| s.to_lowercase()).unwrap_or_default();
        if lower_id.contains("fabric") || lower_id_field.contains("fabric") || lower_inherits.contains("fabric") {
            loader = Some("fabric");
        } else if lower_id.contains("quilt") || lower_id_field.contains("quilt") || lower_inherits.contains("quilt") {
            loader = Some("quilt");
        } else if lower_id.contains("neoforge") || lower_id_field.contains("neoforge") || lower_inherits.contains("neoforge") {
            loader = Some("neoforge");
        } else if lower_id.contains("forge") || lower_id_field.contains("forge") || lower_inherits.contains("forge") {
            loader = Some("forge");
        }
    }

    let final_loader = match loader {
        Some(l) => l.to_string(),
        None => {
            if inherits_from.is_none() {
                "vanilla".to_string()
            } else {
                "unknown".to_string()
            }
        }
    };

    // 2. Extract Minecraft Version
    let mc_version = if let Some(cv) = parsed.get("clientVersion").and_then(|v| v.as_str()).filter(|s| is_likely_mc_version(s)) {
        Some(cv.to_string())
    } else if let Some(inherits) = inherits_from.filter(|s| is_likely_mc_version(s)) {
        Some(inherits.to_string())
    } else if is_likely_mc_version(id_field) {
        Some(id_field.to_string())
    } else if let Some(assets) = parsed.get("assets").and_then(|v| v.as_str()).filter(|a| is_likely_mc_version(a)) {
        Some(assets.to_string())
    } else if is_likely_mc_version(folder_id) {
        Some(folder_id.to_string())
    } else {
        None
    };

    (mc_version, final_loader)
}

/// Scan a `.minecraft`-style game directory's `versions/` folder and report
/// what's actually installed on disk. Works for any launcher's directory
/// layout (vanilla, or this launcher's own installs) since it just reads
/// the standard `versions/<id>/<id>.json` + `<id>.jar` structure.
#[tauri::command]
pub async fn scan_minecraft_versions(
    state: State<'_, AppState>,
    directory: Option<String>,
) -> Result<Vec<LocalVersionInfo>, String> {
    let game_dir = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.settings.lock().unwrap_or_else(|e| e.into_inner()).resolved_game_directory());

    let versions_dir = game_dir.join("versions");
    if !versions_dir.is_dir() {
        return Ok(Vec::new());
    }

    let entries = std::fs::read_dir(&versions_dir)
        .map_err(|e| format!("Failed to read versions directory: {e}"))?;

    let mut found = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let id = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };

        let json_path = path.join(format!("{id}.json"));
        if !json_path.is_file() {
            // Not a real version folder (no metadata json) — skip it.
            continue;
        }

        // Try to pull out the actual Minecraft version this entry targets,
        // and use JSON inspection to detect loader instead of relying on folder name.
        let (minecraft_version, _inherits_from, jar_target, loader) = match std::fs::read_to_string(&json_path) {
            Ok(contents) => {
                let parsed: serde_json::Value = serde_json::from_str(&contents).unwrap_or_default();
                let inherits = parsed.get("inheritsFrom").and_then(|v| v.as_str()).map(String::from);
                let (mc_ver, detected_loader) = detect_version_info_from_json(&parsed, &contents, &id);
                let jar_field = parsed.get("jar").and_then(|v| v.as_str()).map(String::from);
                let jar_target = jar_field.or_else(|| inherits.clone()).unwrap_or_else(|| id.clone());
                (mc_ver, inherits, jar_target, detected_loader)
            }
            Err(_) => {
                let lower = id.to_lowercase();
                let fallback_loader = if lower.contains("fabric") {
                    "fabric"
                } else if lower.contains("quilt") {
                    "quilt"
                } else if lower.contains("neoforge") {
                    "neoforge"
                } else if lower.contains("forge") {
                    "forge"
                } else if is_likely_mc_version(&id) {
                    "vanilla"
                } else {
                    "unknown"
                };
                (if is_likely_mc_version(&id) { Some(id.clone()) } else { None }, None, id.clone(), fallback_loader.to_string())
            }
        };

        // The jar can live either in this version's own folder or in the
        // folder of whatever version it inherits its jar from.
        let has_jar = path.join(format!("{id}.jar")).is_file()
            || versions_dir
                .join(&jar_target)
                .join(format!("{jar_target}.jar"))
                .is_file();

        found.push(LocalVersionInfo {
            id,
            has_jar,
            minecraft_version,
            loader,
            path: path.to_string_lossy().to_string(),
        });
    }

    found.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(found)
}

/// List every distinct (minecraft_version, loader, loader_version) already
/// installed for a tracked instance, anywhere on disk. Pulled straight from
/// in-memory state — no network or filesystem I/O — so the frontend can
/// populate a version picker with "already downloaded" entries instantly,
/// before (or even without) waiting on the full Mojang manifest fetch.
#[tauri::command]
pub async fn get_cached_versions(state: State<'_, AppState>) -> Result<Vec<CachedVersionInfo>, String> {
    let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for inst in instances.iter() {
        let key = (inst.minecraft_version.clone(), inst.loader.clone(), inst.loader_version.clone());
        if seen.insert(key) {
            out.push(CachedVersionInfo {
                minecraft_version: inst.minecraft_version.clone(),
                loader: inst.loader.clone(),
                loader_version: inst.loader_version.clone(),
            });
        }
    }
    Ok(out)
}

/// Install a Minecraft version with optional mod loader.
#[tauri::command]
pub async fn install_minecraft(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    payload: InstallRequestPayload,
) -> Result<InstalledInstance, String> {
    use mc_launcher_core::prelude::*;

    let _download_guard = crate::state::ActiveDownloadGuard::new(&app);
    let mc_version = payload.minecraft_version.clone();
    let loader_type = payload.loader.clone();
    let loader_ver = payload.loader_version.clone();
    logger::debug(
        &app,
        &state,
        "INSTALL",
        &format!(
            "install_minecraft requested: mc={:?} loader={:?} loader_version={:?} active_downloads_before={}",
            mc_version,
            loader_type,
            loader_ver,
            state.active_downloads.load(std::sync::atomic::Ordering::SeqCst)
        ),
    );

    // Each install owns its pause/cancel flags, registered under its
    // download id, so installs never interfere with each other.
    let download_id = payload
        .download_id
        .clone()
        .filter(|d| !d.trim().is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let control = state.register_install_control(&download_id);
    let _control_guard = crate::state::InstallControlGuard::new(&app, &download_id);
    let control_for_progress = control.clone();
    let control_for_retry = control.clone();

    // If this install is updating/reinstalling an existing instance, look up its
    // record first so we preserve its playtime, launch count, directories, and settings.
    let old_instance: Option<InstalledInstance> = if let Some(ref old_id) = payload.old_version_id {
        state.instances.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|i| &i.version_id == old_id).cloned()
    } else {
        None
    };

    // Root directory for this instance. Each instance maintains its own
    // isolated `libraries/`, `assets/`, `versions/`, `mods/`, and configs
    // to avoid inter-instance conflicts and version collision issues.
    let default_minecraft_dir = state.settings.lock().unwrap_or_else(|e| e.into_inner()).resolved_game_directory();

    let _display_name = payload.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| {
        if let Some(ref old_inst) = old_instance {
            old_inst.name.clone()
        } else if loader_type == "vanilla" || loader_type.is_empty() {
            mc_version.clone()
        } else {
            format!("{mc_version} ({loader_type})")
        }
    });

    let game_dir = if let Some(ref dir) = payload.directory {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            if let Some(ref old_inst) = old_instance {
                PathBuf::from(&old_inst.directory)
            } else {
                default_minecraft_dir.clone()
            }
        } else {
            PathBuf::from(crate::models::sanitize_user_path(trimmed))
        }
    } else if let Some(ref old_inst) = old_instance {
        PathBuf::from(&old_inst.directory)
    } else {
        // No directory chosen = "Shared Default": use the default
        // .minecraft folder itself. (Separated instances are sent from the
        // frontend with an explicit `<default>/!Instances/<name>` path.)
        default_minecraft_dir.clone()
    };

    let minecraft_dir = if let Some(ref old_inst) = old_instance {
        PathBuf::from(old_inst.minecraft_dir())
    } else if game_dir == default_minecraft_dir {
        // Shared-default install: data dir IS the .minecraft root.
        game_dir.clone()
    } else {
        // Custom / !Instances directory: the instance's own data folder is
        // separate from the shared .minecraft root where versions/libraries/
        // assets live. Use the shared root so the two fields are distinct and
        // `delete_instance_data` can safely wipe just the instance folder.
        default_minecraft_dir.clone()
    };

    // Installs that target the *same* folder (e.g. two "Shared Default"
    // installs into .minecraft) would otherwise write the same
    // libraries / assets / version jars at the same time and can corrupt
    // each other, so those run one after another. Installs into different
    // folders (Separated / Custom) are unaffected and run in parallel.
    let dir_lock = state.install_dir_lock(&minecraft_dir);
    let _dir_guard = {
        let mut announced = false;
        loop {
            if control.cancelled.load(Ordering::Relaxed) {
                let wait_label = if loader_type == "vanilla" || loader_type.is_empty() {
                    mc_version.clone()
                } else {
                    format!("{mc_version} ({loader_type})")
                };
                let _ = app.emit("download-progress", &DownloadProgressInfo {
                    id: download_id.clone(),
                    label: wait_label,
                    minecraft_version: mc_version.clone(),
                    loader: loader_type.clone(),
                    stage: "Cancelled".to_string(),
                    current_file: String::new(),
                    active_files: Vec::new(),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    percent: 0.0,
                    speed_bps: 0.0,
                    eta_seconds: None,
                    status: "cancelled".to_string(),
                    message: Some("Installation cancelled".to_string()),
                });
                return Err("Installation cancelled".to_string());
            }
            match dir_lock.clone().try_lock_owned() {
                Ok(guard) => break guard,
                Err(_) => {
                    if !announced {
                        announced = true;
                        let wait_label = if loader_type == "vanilla" || loader_type.is_empty() {
                            mc_version.clone()
                        } else {
                            format!("{mc_version} ({loader_type})")
                        };
                        let _ = app.emit("download-progress", &DownloadProgressInfo {
                            id: download_id.clone(),
                            label: wait_label,
                            minecraft_version: mc_version.clone(),
                            loader: loader_type.clone(),
                            stage: "Waiting for another install in this folder…".to_string(),
                            current_file: String::new(),
                            active_files: Vec::new(),
                            downloaded_bytes: 0,
                            total_bytes: None,
                            percent: 0.0,
                            speed_bps: 0.0,
                            eta_seconds: None,
                            status: "downloading".to_string(),
                            message: None,
                        });
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
            }
        }
    };

    // Create the instance directory.
    std::fs::create_dir_all(&game_dir)
        .map_err(|e| format!("Failed to create instance directory: {e}"))?;

    logger::info(&app, &state, "LAUNCHER", &format!(
        "Installing Minecraft {} with {} loader in isolated instance folder: {}",
        payload.minecraft_version, payload.loader, game_dir.display()
    ));

    // If this install is actually replacing an existing instance (its
    // Minecraft version and/or loader changed, so it has to be
    // reinstalled), free up that old instance's version folder and tracked
    // entry *now* — before picking a folder name for the new install —
    // so the new install can reclaim the exact same instance-named folder
    // instead of finding it "taken" and falling back to "<name> (2)".
    if let Some(old_id) = payload.old_version_id.clone() {
        // What kind of instance is being replaced? Prefer the tracked record;
        // fall back to reading its version json for an instance that was only
        // picked up by the disk scan (so it never had a tracked record).
        let old_is_loader: Option<bool> = {
            let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
            instances
                .iter()
                .find(|i| i.version_id == old_id)
                .map(|i| {
                    let l = i.loader.trim().to_lowercase();
                    !l.is_empty() && l != "vanilla" && l != "unknown"
                })
        }
        .or_else(|| {
            let json_path = minecraft_dir
                .join("versions")
                .join(&old_id)
                .join(format!("{old_id}.json"));
            let contents = std::fs::read_to_string(&json_path).ok()?;
            let parsed: serde_json::Value = serde_json::from_str(&contents).ok()?;
            let (_, detected) = detect_version_info_from_json(&parsed, &contents, &old_id);
            Some(matches!(detected.as_str(), "fabric" | "quilt" | "forge" | "neoforge"))
        });

        // The folder of a *vanilla* install is just the Minecraft version
        // itself and is shared infrastructure (every loader instance on that
        // version inherits from it). A loader instance, on the other hand,
        // owns its folder. NOTE: do not guess "is this a vanilla folder?"
        // from the name alone — loader instances are named after the user's
        // display name and can start with a digit too (e.g. "26.2 (3)"), which
        // used to make this code skip the delete and leave the old folder
        // behind as a second, duplicate instance.
        let old_is_vanilla_base_folder = old_instance
            .as_ref()
            .map(|i| i.minecraft_version == old_id)
            .unwrap_or(false);

        if old_is_loader == Some(true) && !old_is_vanilla_base_folder {
            let old_dir = minecraft_dir.join("versions").join(&old_id);
            if old_dir.is_dir() {
                let _ = std::fs::remove_dir_all(&old_dir);
            }
        } else if old_is_loader == Some(false) && old_is_vanilla_base_folder && old_id != mc_version {
            // A tracked *vanilla* instance is being replaced by a different
            // Minecraft version. Its record is dropped below; if nothing else
            // is built on that vanilla folder, remove the folder as well.
            // Otherwise the disk scan would resurface it as a second
            // ("hidden") vanilla instance right after the edit. Shared
            // libraries/ and assets/ are never touched here, so nothing that
            // is already downloaded has to be fetched again.
            let still_needed = {
                let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
                instances.iter().any(|i| {
                    i.version_id != old_id
                        && i.minecraft_version == old_id
                        && !(i.loader.trim().is_empty() || i.loader.eq_ignore_ascii_case("vanilla"))
                })
            };
            if !still_needed {
                let old_dir = minecraft_dir.join("versions").join(&old_id);
                if old_dir.is_dir() {
                    let _ = std::fs::remove_dir_all(&old_dir);
                }
            }
        }
        {
            let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
            instances.retain(|i| i.version_id != old_id);
        }
        state.save_instances();
    }

    // ── Ensure a known-good managed Java is ready *before* we run a
    // Forge/NeoForge installer jar ────────────────────────────────────────
    //
    // Forge/NeoForge installers run their own "processor" step that
    // recompresses parts of the vanilla client jar and checks the result
    // against precomputed hashes. Some Linux distros ship `zlib-ng-compat`
    // as the system libz, which the JVM's zip handling picks up and which
    // produces different (but still valid) compressed bytes than stock
    // zlib — the installer's processor then sees a "hash mismatch" even
    // though nothing is actually corrupt (see
    // https://github.com/MinecraftForge/Installer/issues/80). Azul's Zulu
    // builds — what this launcher's own Smart Java Detection downloads —
    // bundle their own zlib and aren't affected, but that managed JRE was
    // previously only ensured to exist *after* install finished (to get
    // ready for the next launch), not before running the loader installer
    // itself. Do it here too so Forge/NeoForge always run on a JRE that
    // can't hit this class of bug, instead of whatever system Java happens
    // to be first on PATH/JAVA_HOME.
    let is_loader_install = !(loader_type == "vanilla" || loader_type.is_empty());
    let ensured_java_executable: Option<PathBuf> = if is_loader_install {
        let mc_version_for_java = mc_version.clone();
        let vanilla_version = tokio::task::spawn_blocking(move || {
            mc_launcher_core::install::client::fetch_vanilla_version(&mc_version_for_java)
        })
        .await
        .ok()
        .and_then(|r| r.ok());

        match vanilla_version {
            Some(version) => {
                match crate::commands::java::ensure_java_for_version(&app, &state, &version, false).await {
                    Ok(path) => Some(path),
                    Err(e) => {
                        logger::warn(&app, &state, "LAUNCHER", &format!(
                            "Couldn't prepare a managed Java for the {loader_type} installer ({e}) — falling back to autodetection, which may hit https://github.com/MinecraftForge/Installer/issues/80 on some distros"
                        ));
                        crate::commands::java::find_any_managed_java()
                    }
                }
            }
            None => crate::commands::java::find_any_managed_java(),
        }
    } else {
        None
    };

    // The installer (`Launcher`) is always rooted at the shared default
    // Minecraft directory, never the custom instance directory — this is
    // what makes `versions/`, `libraries/`, and `assets/` land in the
    // default `.minecraft` folder regardless of where the instance's own
    // game directory is.
    let dir = minecraft_dir.clone();

    // Separate clones kept alive for use *after* the spawn_blocking closure
    // below (which moves `mc_version` / `loader_type` into itself).
    let mc_version_outer = mc_version.clone();
    let loader_type_outer = loader_type.clone();

    let label = if loader_type == "vanilla" || loader_type.is_empty() {
        mc_version.clone()
    } else {
        format!("{mc_version} ({loader_type})")
    };

    // This instance's eventual display name — used below to name its
    // version folder, so decide it now rather than after the install.
    let display_name = payload.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| label.clone());
    let versions_dir = minecraft_dir.join("versions");
    let is_loader = !(loader_type == "vanilla" || loader_type.is_empty());

    // Keep instances cleanly separated: each instance downloads and maintains
    // its own libraries and assets rather than borrowing from other instances.
    let reuse_source_id: Option<String> = None;

    if let Some(src_id) = reuse_source_id {
        let target_id = unique_version_folder_name(
            &versions_dir,
            &sanitize_instance_folder_name(&display_name),
            None,
        );
        let versions_dir_for_copy = versions_dir.clone();
        let src_id_for_copy = src_id.clone();
        let target_id_for_copy = target_id.clone();
        let copy_result = tokio::task::spawn_blocking(move || {
            copy_version_folder(&versions_dir_for_copy, &src_id_for_copy, &target_id_for_copy)
        })
        .await
        .map_err(|e| format!("Copy task failed: {e}"))?;

        match copy_result {
            Ok(()) => {
                logger::info(&app, &state, "LAUNCHER", &format!(
                    "Reusing already-downloaded {} ({}) from '{}' for '{}' — no download needed",
                    mc_version, loader_type, src_id, target_id
                ));

                let info = DownloadProgressInfo {
                    id: download_id.clone(),
                    label: label.clone(),
                    minecraft_version: mc_version.clone(),
                    loader: loader_type.clone(),
                    stage: "Completed".to_string(),
                    current_file: String::new(),
                    active_files: Vec::new(),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    percent: 100.0,
                    speed_bps: 0.0,
                    eta_seconds: Some(0),
                    status: "completed".to_string(),
                    message: Some("Reused existing install".to_string()),
                };
                let _ = app.emit("download-progress", &info);

                let instance = InstalledInstance {
                    id: crate::models::pick_instance_id(
                        &state.instances.lock().unwrap_or_else(|e| e.into_inner()),
                        old_instance.as_ref(),
                        &target_id,
                    ),
                    name: display_name,
                    version_id: target_id,
                    minecraft_version: payload.minecraft_version.clone(),
                    loader: payload.loader.clone(),
                    loader_version: payload.loader_version.clone(),
                    directory: game_dir.to_string_lossy().to_string(),
                    minecraft_directory: minecraft_dir.to_string_lossy().to_string(),
                    installed_at: old_instance
                        .as_ref()
                        .map(|i| i.installed_at.clone())
                        .unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()),
                    total_playtime_seconds: old_instance.as_ref().map(|i| i.total_playtime_seconds).unwrap_or(0),
                    playtime_history: old_instance
                        .as_ref()
                        .map(|i| i.playtime_history.clone())
                        .unwrap_or_default(),
                    last_played_at: old_instance.as_ref().and_then(|i| i.last_played_at.clone()),
                    launch_count: old_instance.as_ref().map(|i| i.launch_count).unwrap_or(0),
                    java_path: old_instance.as_ref().and_then(|i| i.java_path.clone()),
                    min_ram_mb: old_instance.as_ref().and_then(|i| i.min_ram_mb),
                    max_ram_mb: old_instance.as_ref().and_then(|i| i.max_ram_mb),
                    jvm_args: old_instance.as_ref().and_then(|i| i.jvm_args.clone()),
                    always_offline: old_instance.as_ref().map(|i| i.always_offline).unwrap_or(false),
                    icon: old_instance.as_ref().and_then(|i| i.icon.clone()),
                };

                {
                    let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
                    instances.retain(|i| i.version_id != instance.version_id);
                    instances.push(instance.clone());
                }
                state.save_instances();

                // Best-effort Java setup, same as the normal install path.
                {
                    use mc_launcher_core::prelude::*;
                    let dir_for_java = minecraft_dir.clone();
                    let vid_for_java = instance.version_id.clone();
                    let version_for_java = tokio::task::spawn_blocking(move || {
                        Launcher::new(&dir_for_java).load_version(&vid_for_java)
                    })
                    .await
                    .ok()
                    .and_then(|r| r.ok());

                    if let Some(version) = version_for_java {
                        if let Err(e) = crate::commands::java::ensure_java_for_version(&app, &state, &version, false).await {
                            logger::warn(&app, &state, "LAUNCHER", &format!(
                                "Couldn't prepare Java for {} yet (will retry at launch): {e}",
                                instance.version_id
                            ));
                        }
                    }
                }

                return Ok(instance);
            }
            Err(e) => {
                logger::warn(&app, &state, "LAUNCHER", &format!(
                    "Failed to reuse existing install ({e}), downloading fresh instead"
                ));
                // Fall through to the normal download path below.
            }
        }
    }

    let app_for_progress = app.clone();
    let id_for_progress = download_id.clone();
    let label_for_progress = label.clone();
    let mc_version_for_progress = mc_version.clone();
    let loader_for_progress = loader_type.clone();
    // Shared byte counter so the final "completed" event (emitted *after*
    // the spawn_blocking install closure returns) can report the real total
    // downloaded instead of hardcoding 0.
    let total_bytes_downloaded_outer = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let total_bytes_downloaded_for_progress = total_bytes_downloaded_outer.clone();
    let total_bytes_downloaded_retry = total_bytes_downloaded_outer.clone();

    let last_percent_outer = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let last_percent_for_progress = last_percent_outer.clone();
    let last_percent_retry = last_percent_outer.clone();

    // How many files were already on disk (reused as-is) vs. actually
    // downloaded. Logged after the install so a reinstall/edit can be
    // verified to fetch only what is missing.
    let files_reused_outer = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let files_reused_for_progress = files_reused_outer.clone();
    let files_fetched_outer = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let files_fetched_for_progress = files_fetched_outer.clone();

    // Run blocking install in a separate thread
    let install_outcome = tokio::task::spawn_blocking(move || {
        let launcher = Launcher::new(&dir);
        let build_loader = || match loader_type.as_str() {
            "fabric" => Some(LoaderSpec::Fabric {
                version: if loader_ver == "latest" {
                    LoaderVersion::LatestStable
                } else {
                    LoaderVersion::Exact(loader_ver.clone())
                },
            }),
            "quilt" => Some(LoaderSpec::Quilt {
                version: if loader_ver == "latest" {
                    LoaderVersion::LatestStable
                } else {
                    LoaderVersion::Exact(loader_ver.clone())
                },
            }),
            "forge" => Some(LoaderSpec::Forge {
                version: if loader_ver == "latest" {
                    LoaderVersion::LatestStable
                } else {
                    LoaderVersion::Exact(loader_ver.clone())
                },
            }),
            "neoforge" => Some(LoaderSpec::NeoForge {
                version: if loader_ver == "latest" {
                    LoaderVersion::LatestStable
                } else {
                    LoaderVersion::Exact(loader_ver.clone())
                },
            }),
            _ => None, // vanilla
        };

        let build_request = || InstallRequest {
            minecraft_version: mc_version.clone(),
            loader: build_loader(),
            java: JavaInstallPolicy::Auto,
            // Prefer the managed JRE we resolved (and downloaded if
            // necessary) up front, before this closure started, so
            // Forge/NeoForge installers run on a known-good Java instead
            // of risking a system Java linked against zlib-ng, which is
            // known to produce hash mismatches during Forge's install
            // processor step (see
            // https://github.com/MinecraftForge/Installer/issues/80).
            // Falls back to whatever's already in the managed folder if
            // that upfront resolution didn't find/download anything.
            java_executable: ensured_java_executable
                .clone()
                .or_else(crate::commands::java::find_any_managed_java),
            skip_assets: payload.skip_assets.unwrap_or(false),
        };

        // ── Progress tracking state, captured by the reporter closure ──
        use mc_launcher_core::progress::InstallStage;
        let mut current_stage = InstallStage::ResolveVersion;
        let mut current_stage_label = String::from("Preparing");
        let mut current_file = String::new();
        let mut current_task_total: Option<u64> = None;
        let mut per_label_last_received: HashMap<String, u64> = HashMap::new();
        // Every file actively downloading right now (started, not yet
        // finished), in start order — the parallel downloader can have up
        // to its worker-pool size of these in flight at once. Paired with
        // `label_display` to turn the download plan's internal `label`
        // into the human-readable filename the UI actually shows.
        let mut active_labels: Vec<String> = Vec::new();
        let mut label_display: HashMap<String, String> = HashMap::new();
        // Total byte size per active file, when the server reported one,
        // so we can blend how far *all* in-flight files have gotten (not
        // just the most recently-started one) into the percent estimate.
        let mut per_label_total: HashMap<String, u64> = HashMap::new();
        let mut cumulative_bytes: u64 = 0;
        // Reset every time we enter a new stage, since each stage now owns
        // its own fixed slice of the overall bar (see `stage_weight`).
        let mut tasks_started: u64 = 0;
        let mut tasks_done: u64 = 0;
        let mut speed_window_start = Instant::now();
        let mut speed_window_bytes: u64 = 0;
        let mut speed_bps: f64 = 0.0;
        let mut last_emit = Instant::now();
        // Overall elapsed-time-vs-percent extrapolation is far more robust
        // than a per-file byte estimate (most files are far too small/fast
        // to ever report a meaningful "total" before they finish), and it
        // naturally accounts for every stage, not just raw downloads.
        let install_start = Instant::now();
        // The bar must never move backwards, so remember the highest
        // percent we've reported so far and never drop below it.
        let mut best_percent: f64 = 0.0;
        // Shared with the code *after* `install_with_progress` returns (via
        // `total_bytes_downloaded_outer`, cloned before this closure took
        // ownership of everything else), so the final "completed" event can
        // report the real total instead of hardcoding 0 bytes downloaded.
        let total_bytes_downloaded = total_bytes_downloaded_for_progress;

        let app_for_retry = app_for_progress.clone();
        let id_for_retry = id_for_progress.clone();
        let label_for_retry = label_for_progress.clone();
        let mc_version_for_retry = mc_version_for_progress.clone();
        let loader_for_retry = loader_for_progress.clone();

        let mut reporter = move |event: mc_launcher_core::progress::ProgressEvent| {
            use mc_launcher_core::progress::ProgressEvent as PE;

            // Cancellation check (also unblocks a paused download).
            if control_for_progress.cancelled.load(Ordering::Relaxed) {
                std::panic::panic_any(CANCEL_MARKER.to_string());
            }
            // Genuine pause: block this thread (the library's own download
            // loop) until resumed or cancelled, so no bytes move while paused.
            while control_for_progress.paused.load(Ordering::Relaxed) {
                let active_files_display: Vec<ActiveFileProgress> = active_labels
                    .iter()
                    .map(|l| {
                        let name = label_display.get(l).cloned().unwrap_or_else(|| l.clone());
                        let percent = per_label_total.get(l).filter(|t| **t > 0).map(|total| {
                            let received = per_label_last_received.get(l).copied().unwrap_or(0);
                            (received as f64 / *total as f64 * 100.0).clamp(0.0, 100.0)
                        });
                        ActiveFileProgress { name, percent }
                    })
                    .collect();
                let in_flight_frac_sum: f64 = active_labels
                    .iter()
                    .filter_map(|l| {
                        let total = per_label_total.get(l)?;
                        if *total == 0 {
                            return None;
                        }
                        let received = per_label_last_received.get(l).copied().unwrap_or(0);
                        Some((received as f64 / *total as f64).clamp(0.0, 1.0))
                    })
                    .sum();
                let info = DownloadProgressInfo {
                    id: id_for_progress.clone(),
                    label: label_for_progress.clone(),
                    minecraft_version: mc_version_for_progress.clone(),
                    loader: loader_for_progress.clone(),
                    stage: current_stage_label.clone(),
                    current_file: current_file.clone(),
                    active_files: active_files_display,
                    downloaded_bytes: cumulative_bytes,
                    total_bytes: current_task_total,
                    percent: best_percent.max(overall_percent(&current_stage, tasks_started, tasks_done, in_flight_frac_sum)),
                    speed_bps: 0.0,
                    eta_seconds: None,
                    status: "paused".to_string(),
                    message: None,
                };
                let _ = app_for_progress.emit("download-progress", &info);
                std::thread::sleep(std::time::Duration::from_millis(250));
                if control_for_progress.cancelled.load(Ordering::Relaxed) {
                    std::panic::panic_any(CANCEL_MARKER.to_string());
                }
            }

            match event {
                PE::StageStarted { stage } => {
                    current_stage = stage.clone();
                    current_stage_label = format!("{stage:?}");
                    // Each stage owns its own slice of the overall bar, so
                    // task counters restart clean instead of diluting into
                    // an ever-growing global denominator.
                    tasks_started = 0;
                    tasks_done = 0;
                    current_task_total = None;
                    active_labels.clear();
                    label_display.clear();
                    per_label_last_received.clear();
                    per_label_total.clear();
                }
                PE::TaskStarted { label, path } => {
                    tasks_started += 1;
                    let display = path
                        .file_name()
                        .map(|f| f.to_string_lossy().to_string())
                        .unwrap_or_else(|| label.clone());
                    current_file = display.clone();
                    label_display.insert(label.clone(), display);
                    if !active_labels.contains(&label) {
                        active_labels.push(label.clone());
                    }
                    current_task_total = None;
                }
                PE::TaskSkipped { .. } => {
                    tasks_done += 1;
                    files_reused_for_progress.fetch_add(1, Ordering::Relaxed);
                }
                PE::TaskFinished { label } => {
                    tasks_done += 1;
                    files_fetched_for_progress.fetch_add(1, Ordering::Relaxed);
                    active_labels.retain(|l| l != &label);
                    label_display.remove(&label);
                    per_label_total.remove(&label);
                    current_task_total = None;
                }
                PE::BytesReceived { label, received, total } => {
                    let prev = per_label_last_received.insert(label.clone(), received).unwrap_or(0);
                    let delta = received.saturating_sub(prev);
                    cumulative_bytes += delta;
                    total_bytes_downloaded.fetch_add(delta, Ordering::Relaxed);
                    if let Some(t) = total {
                        per_label_total.insert(label.clone(), t);
                    }
                    current_task_total = total;
                }
                // Live output from the Forge/NeoForge installer jar — this
                // is the one stage that isn't a file download at all (the
                // installer manages its own libraries/patching), so
                // without this the progress bar/status line would just sit
                // there with nothing to show for a couple of minutes.
                // Surface it straight to the log console instead, so it
                // reads like any other in-progress output.
                PE::InstallerOutputLine { line } => {
                    if !line.trim().is_empty() {
                        logger::info(&app_for_progress, &app_for_progress.state::<AppState>(), "LOADER-INSTALL", &line);
                    }
                    current_file = line;
                }
            }

            // Update a smoothed throughput sample roughly every 500ms.
            let now = Instant::now();
            if now.duration_since(speed_window_start).as_millis() >= 500 {
                let elapsed = now.duration_since(speed_window_start).as_secs_f64().max(0.001);
                speed_bps = (cumulative_bytes.saturating_sub(speed_window_bytes)) as f64 / elapsed;
                speed_window_start = now;
                speed_window_bytes = cumulative_bytes;
            }

            // Throttle UI emits to ~10/sec so we don't flood IPC.
            if now.duration_since(last_emit).as_millis() < 100 {
                return;
            }
            last_emit = now;

            let active_files_display: Vec<ActiveFileProgress> = active_labels
                .iter()
                .map(|l| {
                    let name = label_display.get(l).cloned().unwrap_or_else(|| l.clone());
                    let percent = per_label_total.get(l).filter(|t| **t > 0).map(|total| {
                        let received = per_label_last_received.get(l).copied().unwrap_or(0);
                        (received as f64 / *total as f64 * 100.0).clamp(0.0, 100.0)
                    });
                    ActiveFileProgress { name, percent }
                })
                .collect();
            let in_flight_frac_sum: f64 = active_labels
                .iter()
                .filter_map(|l| {
                    let total = per_label_total.get(l)?;
                    if *total == 0 {
                        return None;
                    }
                    let received = per_label_last_received.get(l).copied().unwrap_or(0);
                    Some((received as f64 / *total as f64).clamp(0.0, 1.0))
                })
                .sum();

            let raw_percent = overall_percent(&current_stage, tasks_started, tasks_done, in_flight_frac_sum);
            // Never let the bar (or anything derived from it, like ETA)
            // move backwards — clamp to the best we've seen so far.
            best_percent = best_percent.max(raw_percent);
            last_percent_for_progress.store((best_percent * 100.0) as u32, Ordering::Relaxed);
            let percent = best_percent;

            // Extrapolate remaining time from elapsed time vs. percent
            // complete, rather than the current file's own byte total —
            // most files are small enough to finish before they ever
            // report a "total", which used to leave the ETA stuck on "—"
            // for almost the whole install.
            let elapsed = install_start.elapsed().as_secs_f64();
            let eta = if percent >= 1.0 && percent < 99.5 && elapsed > 1.0 {
                let total_estimated = elapsed / (percent / 100.0);
                Some((total_estimated - elapsed).max(0.0).round() as u64)
            } else {
                None
            };

            let info = DownloadProgressInfo {
                id: id_for_progress.clone(),
                label: label_for_progress.clone(),
                minecraft_version: mc_version_for_progress.clone(),
                loader: loader_for_progress.clone(),
                stage: current_stage_label.clone(),
                current_file: current_file.clone(),
                active_files: active_files_display,
                downloaded_bytes: cumulative_bytes,
                total_bytes: current_task_total,
                percent,
                speed_bps,
                eta_seconds: eta,
                status: "downloading".to_string(),
                message: None,
            };
            let _ = app_for_progress.emit("download-progress", &info);
        };

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // Mojang's metadata/asset servers or loader mirrors occasionally
            // hiccup on a single request (DNS blip, connection reset, body error,
            // CDN glitch) — retry automatically so that flaky network drops
            // never fail an install that can succeed on retry.
            const MAX_ATTEMPTS: u32 = 10;
            let mut attempt: u32 = 0;
            loop {
                attempt += 1;
                let request = build_request();
                match launcher.install_with_progress(request, &mut reporter) {
                    Ok(v) => return Ok(v),
                    Err(e) => {
                        let is_retryable = !e.is_fatal();
                        if is_retryable && attempt < MAX_ATTEMPTS {
                            let app_state = app_for_retry.state::<AppState>();
                            if control_for_retry.cancelled.load(Ordering::Relaxed) {
                                std::panic::panic_any(CANCEL_MARKER.to_string());
                            }
                            logger::warn(
                                &app_for_retry,
                                &app_state,
                                "LAUNCHER",
                                &format!(
                                    "Install attempt {attempt}/{MAX_ATTEMPTS} for {} {} ({}) hit transient error: {e}. Retrying automatically...",
                                    mc_version_for_retry, loader_for_retry, label_for_retry
                                ),
                            );

                            let current_pct = last_percent_retry.load(Ordering::Relaxed) as f64 / 100.0;
                            let retry_info = DownloadProgressInfo {
                                id: id_for_retry.clone(),
                                label: label_for_retry.clone(),
                                minecraft_version: mc_version_for_retry.clone(),
                                loader: loader_for_retry.clone(),
                                stage: "Retrying".to_string(),
                                current_file: String::new(),
                                active_files: Vec::new(),
                                downloaded_bytes: total_bytes_downloaded_retry.load(Ordering::Relaxed),
                                total_bytes: None,
                                percent: current_pct,
                                speed_bps: 0.0,
                                eta_seconds: None,
                                status: "downloading".to_string(),
                                message: Some(format!(
                                    "Connection interrupted ({e}). Automatically retrying ({}/{MAX_ATTEMPTS})...",
                                    attempt + 1
                                )),
                            };
                            let _ = app_for_retry.emit("download-progress", &retry_info);

                            let sleep_secs = (attempt as u64).min(4);
                            for _ in 0..(sleep_secs * 4) {
                                if control_for_retry.cancelled.load(Ordering::Relaxed) {
                                    std::panic::panic_any(CANCEL_MARKER.to_string());
                                }
                                std::thread::sleep(std::time::Duration::from_millis(250));
                            }
                            continue;
                        }
                        return Err(e);
                    }
                }
            }
        }));

        match result {
            Ok(inner) => inner.map_err(|e| format!("Minecraft install failed: {e}")),
            Err(payload) => {
                if payload.downcast_ref::<String>().map(|s| s.as_str() == CANCEL_MARKER).unwrap_or(false) {
                    Err("__CANCELLED__".to_string())
                } else {
                    std::panic::resume_unwind(payload)
                }
            }
        }
    })
    .await
    .map_err(|e| format!("Install task failed: {e}"))?;

    let install_result = match install_outcome {
        Ok(r) => r,
        Err(e) if e == "__CANCELLED__" => {
            let info = DownloadProgressInfo {
                id: download_id.clone(),
                label: label.clone(),
                minecraft_version: mc_version_outer.clone(),
                loader: loader_type_outer.clone(),
                stage: "Cancelled".to_string(),
                current_file: String::new(),
                active_files: Vec::new(),
                downloaded_bytes: 0,
                total_bytes: None,
                percent: 0.0,
                speed_bps: 0.0,
                eta_seconds: None,
                status: "cancelled".to_string(),
                message: Some("Installation cancelled".to_string()),
            };
            let _ = app.emit("download-progress", &info);
            logger::info(&app, &state, "LAUNCHER", "Installation cancelled by user");
            return Err("Installation cancelled".to_string());
        }
        Err(e) => {
            // The frontend only ever shows a short toast/status line for
            // install failures — the *reason* (installer output, network
            // error, etc.) lives in `e` and would otherwise only reach the
            // user if they thought to screenshot a tooltip. Put the full
            // detail in the log (console + logs/latest.log) every time, so
            // "check the logs" is always a real answer, not just for
            // errors someone happened to also print elsewhere.
            logger::error(&app, &state, "LAUNCHER", &format!(
                "Install failed for {} {} ({}): {e}",
                mc_version_outer, loader_type_outer, label
            ));
            let info = DownloadProgressInfo {
                id: download_id.clone(),
                label: label.clone(),
                minecraft_version: mc_version_outer.clone(),
                loader: loader_type_outer.clone(),
                stage: "Error".to_string(),
                current_file: String::new(),
                active_files: Vec::new(),
                downloaded_bytes: 0,
                total_bytes: None,
                percent: 0.0,
                speed_bps: 0.0,
                eta_seconds: None,
                status: "error".to_string(),
                message: Some(e.clone()),
            };
            let _ = app.emit("download-progress", &info);
            return Err(e);
        }
    };

    {
        let info = DownloadProgressInfo {
            id: download_id.clone(),
            label: label.clone(),
            minecraft_version: mc_version_outer.clone(),
            loader: loader_type_outer.clone(),
            stage: "Completed".to_string(),
            current_file: String::new(),
            active_files: Vec::new(),
            downloaded_bytes: total_bytes_downloaded_outer.load(Ordering::Relaxed),
            total_bytes: None,
            percent: 100.0,
            speed_bps: 0.0,
            eta_seconds: Some(0),
            status: "completed".to_string(),
            message: None,
        };
        let _ = app.emit("download-progress", &info);
    }

    logger::info(&app, &state, "LAUNCHER", &format!(
        "Install of {} finished: {} existing file(s) reused as-is, {} file(s) downloaded",
        label,
        files_reused_outer.load(Ordering::Relaxed),
        files_fetched_outer.load(Ordering::Relaxed)
    ));

    // Give the freshly-downloaded loader folder a human-friendly name that
    // matches this instance instead of leaving it as e.g.
    // `fabric-loader-0.19.3-26.1`. Vanilla installs keep their version_id
    // as-is (see the comment above `reuse_source_id`).
    let final_version_id = if is_loader {
        let fresh_id = install_result.version_id.clone();
        // When an existing loader instance is being reinstalled under the
        // same name, give it its old folder name back so its id (and so every
        // shortcut pointing at it) stays exactly the same.
        let preferred_old_id: Option<String> = old_instance.as_ref().and_then(|o| {
            let same_name = sanitize_instance_folder_name(&o.name)
                == sanitize_instance_folder_name(&display_name);
            let owns_folder = o.version_id != o.minecraft_version;
            if same_name && owns_folder && !versions_dir.join(&o.version_id).exists() {
                Some(o.version_id.clone())
            } else {
                None
            }
        });
        let target_id = match preferred_old_id {
            Some(id) => id,
            None => unique_version_folder_name(
                &versions_dir,
                &sanitize_instance_folder_name(&display_name),
                Some(fresh_id.as_str()),
            ),
        };
        let versions_dir_for_rename = versions_dir.clone();
        let fresh_id_for_rename = fresh_id.clone();
        let target_id_for_rename = target_id.clone();
        let rename_result = tokio::task::spawn_blocking(move || {
            rename_version_folder(&versions_dir_for_rename, &fresh_id_for_rename, &target_id_for_rename)
        })
        .await
        .map_err(|e| format!("Rename task failed: {e}"))?;

        match rename_result {
            Ok(()) => target_id,
            Err(e) => {
                logger::warn(&app, &state, "LAUNCHER", &format!(
                    "Couldn't rename install folder to '{}' ({e}), keeping '{}'",
                    target_id, fresh_id
                ));
                fresh_id
            }
        }
    } else {
        install_result.version_id.clone()
    };

    let instance = InstalledInstance {
        id: crate::models::pick_instance_id(
            &state.instances.lock().unwrap_or_else(|e| e.into_inner()),
            old_instance.as_ref(),
            &final_version_id,
        ),
        name: display_name,
        version_id: final_version_id,
        minecraft_version: payload.minecraft_version.clone(),
        loader: payload.loader.clone(),
        loader_version: payload.loader_version.clone(),
        directory: game_dir.to_string_lossy().to_string(),
        minecraft_directory: minecraft_dir.to_string_lossy().to_string(),
        installed_at: old_instance
            .as_ref()
            .map(|i| i.installed_at.clone())
            .unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()),
        total_playtime_seconds: old_instance.as_ref().map(|i| i.total_playtime_seconds).unwrap_or(0),
        playtime_history: old_instance
            .as_ref()
            .map(|i| i.playtime_history.clone())
            .unwrap_or_default(),
        last_played_at: old_instance.as_ref().and_then(|i| i.last_played_at.clone()),
        launch_count: old_instance.as_ref().map(|i| i.launch_count).unwrap_or(0),
        java_path: old_instance.as_ref().and_then(|i| i.java_path.clone()),
        min_ram_mb: old_instance.as_ref().and_then(|i| i.min_ram_mb),
        max_ram_mb: old_instance.as_ref().and_then(|i| i.max_ram_mb),
        jvm_args: old_instance.as_ref().and_then(|i| i.jvm_args.clone()),
        always_offline: old_instance.as_ref().map(|i| i.always_offline).unwrap_or(false),
        icon: old_instance.as_ref().and_then(|i| i.icon.clone()),
    };

    // Save instance to state
    {
        let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        // Replace if same version_id exists
        instances.retain(|i| i.version_id != instance.version_id);
        instances.push(instance.clone());
    }
    state.save_instances();

    {
        let mut hidden = state.hidden_instances.lock().unwrap_or_else(|e| e.into_inner());
        hidden.retain(|h| h != &instance.version_id);
        // The replaced instance no longer exists, so a stale "hidden" entry
        // for its old id must not linger either.
        if let Some(ref old_inst) = old_instance {
            hidden.retain(|h| h != &old_inst.version_id);
        }
    }
    state.save_hidden_instances();

    if let Some(ref old_inst) = old_instance {
        if old_inst.version_id != instance.version_id {
            let mut logs = state.instance_logs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(l) = logs.remove(&old_inst.version_id) {
                logs.insert(instance.version_id.clone(), l);
            }
            drop(logs);
            state.rename_instance_log_file(&old_inst.version_id, &instance.version_id);
        }
    }

    // The instance's id changed (different version/loader/folder name):
    // re-point its shortcuts so they don't end up referencing an instance
    // that "no longer exists".
    if let Some(ref old_inst) = old_instance {
        if old_inst.version_id != instance.version_id {
            crate::commands::shortcuts::rekey_instance_shortcuts(
                &app,
                &state,
                &old_inst.version_id,
                &instance.version_id,
            );
        }
    }

    logger::info(&app, &state, "LAUNCHER", &format!(
        "✓ Successfully installed {}",
        instance.version_id
    ));

    // Best-effort: make sure a suitable Java is ready for this instance
    // right away (downloading one via Smart Java Detection if needed),
    // instead of waiting until the user hits Play. Failures here don't
    // fail the install — launch will simply retry Java setup then.
    {
        // Version files (and thus the version JSON we need to load here)
        // live under `minecraft_dir`, not the instance's own `game_dir`.
        let dir_for_java = minecraft_dir.clone();
        let vid_for_java = instance.version_id.clone();
        let version_for_java = tokio::task::spawn_blocking(move || {
            Launcher::new(&dir_for_java).load_version(&vid_for_java)
        })
        .await
        .ok()
        .and_then(|r| r.ok());

        if let Some(version) = version_for_java {
            if let Err(e) = crate::commands::java::ensure_java_for_version(&app, &state, &version, false).await {
                logger::warn(&app, &state, "LAUNCHER", &format!(
                    "Couldn't prepare Java for {} yet (will retry at launch): {e}",
                    instance.version_id
                ));
            }
        }
    }

    Ok(instance)
}

/// Launch a Minecraft instance.
#[tauri::command]
pub async fn launch_minecraft(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    version_id: String,
    // `None` defers to the "Always Launch Offline" setting; `Some(_)` is an
    // explicit per-launch choice from the gear menu (▶ PLAY vs Launch
    // Offline), which always wins over the saved setting for that one launch.
    offline: Option<bool>,
    quick_play_singleplayer: Option<String>,
    quick_play_multiplayer: Option<String>,
    force: Option<bool>,
) -> Result<(), String> {
    use mc_launcher_core::prelude::*;
    logger::debug(
        &app,
        &state,
        "LAUNCHER",
        &format!(
            "launch_minecraft requested: version_id={version_id} offline={offline:?} quick_play_singleplayer={quick_play_singleplayer:?} quick_play_multiplayer={quick_play_multiplayer:?} tracked_instances={} active_downloads={}",
            state.running_instances.lock().map(|m| m.len()).unwrap_or(0),
            state.active_downloads.load(std::sync::atomic::Ordering::SeqCst)
        ),
    );

    let offline = offline.unwrap_or_else(|| {
        let inst_offline = state
            .instances
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|i| i.version_id == version_id)
            .map(|i| i.always_offline)
            .unwrap_or(false);
        inst_offline || state.settings.lock().unwrap_or_else(|e| e.into_inner()).always_launch_offline
    });

    // Only block re-launching the *same* instance while it's already
    // running unless the user explicitly requested to force relaunch it;
    // different instances are allowed to run side by side, each
    // tracked independently with its own console.
    if !force.unwrap_or(false) {
        let running_instances = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
        if running_instances
            .get(&version_id)
            .map(|i| i.running)
            .unwrap_or(false)
        {
            return Err("This instance is already running".to_string());
        }
    }

    // Get active account info
    let (username, active_account_id, active_account_type, active_mc_uuid) = {
        let accounts = state.accounts.lock().unwrap_or_else(|e| e.into_inner());
        let account = accounts
            .iter()
            .find(|a| a.is_active)
            .ok_or_else(|| "No active account. Please add an account first.".to_string())?;
        (
            account.username.clone(),
            account.id.clone(),
            account.account_type.clone(),
            account.mc_uuid.clone(),
        )
    };

    // Use whichever directory this instance was actually installed into (if
    // we're tracking it), so a custom per-instance directory is respected;
    // otherwise fall back to the globally configured game directory.
    let already_tracked = {
        let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        instances.iter().any(|i| i.version_id == version_id)
    };

    // `game_dir` is the instance's own directory (mods/saves/resourcepacks/
    // config/logs — a custom path if one was chosen at install time).
    // `minecraft_dir` is where `versions/`, `libraries/`, and `assets/`
    // actually live, which is always the default Minecraft directory for
    // any instance installed after the split, and the same as `game_dir`
    // for older/untracked instances.
    let (game_dir, minecraft_dir) = {
        let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        instances
            .iter()
            .find(|i| i.version_id == version_id)
            .map(|i| (PathBuf::from(&i.directory), PathBuf::from(i.minecraft_dir())))
    }
    .unwrap_or_else(|| {
        let default_dir = state.settings.lock().unwrap_or_else(|e| e.into_inner()).resolved_game_directory();
        (default_dir.clone(), default_dir)
    });

    // Self-heal: if the stored minecraft_directory has no library jars
    // (libraries/ is absent or empty) but the instance's own directory does,
    // the stored value is stale — e.g. an instance installed before
    // per-instance isolation existed, or one where the metadata was saved
    // with the wrong path.  Correct it on the fly so this launch works, and
    // persist the fix to instances.json so future launches and the
    // verify-on-launch pass are both corrected automatically.
    let minecraft_dir = {
        // Count how many .jar files exist under each candidate libraries/ dir.
        // We only need to know "at least one exists" — stop immediately.
        let has_any_jar = |root: &std::path::Path| -> bool {
            let lib_dir = root.join("libraries");
            if !lib_dir.is_dir() {
                return false;
            }
            // Walk at most a few levels deep; libraries are always nested
            // (e.g. libraries/org/lwjgl/lwjgl/3.2.2/lwjgl-3.2.2.jar).
            fn walk(dir: &std::path::Path, depth: u8) -> bool {
                if depth == 0 { return false; }
                let Ok(rd) = std::fs::read_dir(dir) else { return false; };
                for entry in rd.flatten() {
                    let path = entry.path();
                    if path.extension().is_some_and(|e| e == "jar") {
                        return true;
                    }
                    if path.is_dir() && walk(&path, depth - 1) {
                        return true;
                    }
                }
                false
            }
            walk(&lib_dir, 6)
        };

        let stored_has_libs = has_any_jar(&minecraft_dir);
        let game_dir_has_libs = has_any_jar(&game_dir);

        if !stored_has_libs && game_dir_has_libs && minecraft_dir != game_dir {
            logger::info(&app, &state, "LAUNCHER", &format!(
                "Auto-correcting minecraft_directory for '{}': stored path '{}' has no libraries; \
                 using instance directory '{}' instead and persisting the fix.",
                version_id,
                minecraft_dir.display(),
                game_dir.display(),
            ));
            // Persist the correction so the next launch and the verify pass
            // both use the right path without needing a reinstall.
            {
                let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(inst) = instances.iter_mut().find(|i| i.version_id == version_id) {
                    inst.minecraft_directory = game_dir.to_string_lossy().to_string();
                }
            }
            state.save_instances();
            game_dir.clone()
        } else {
            minecraft_dir
        }
    };


    // If this instance isn't in our tracked list yet (e.g. it was installed
    // by another launcher, dropped into `versions/` manually, or otherwise
    // only ever showed up via the on-disk scan), register it now so it
    // persists in `instances.json` like any other install.
    if !already_tracked {
        let version_json_path = minecraft_dir.join("versions").join(&version_id).join(format!("{version_id}.json"));
        let (minecraft_version, loader) = match std::fs::read_to_string(&version_json_path) {
            Ok(contents) => {
                let parsed: serde_json::Value = serde_json::from_str(&contents).unwrap_or_default();
                let (mc_ver, det_loader) = detect_version_info_from_json(&parsed, &contents, &version_id);
                let final_mc = mc_ver.unwrap_or_else(|| {
                    if is_likely_mc_version(&version_id) {
                        version_id.clone()
                    } else {
                        "unknown".to_string()
                    }
                });
                (final_mc, det_loader)
            }
            Err(_) => {
                let final_mc = if is_likely_mc_version(&version_id) {
                    version_id.clone()
                } else {
                    "unknown".to_string()
                };
                (final_mc, "unknown".to_string())
            }
        };

        let new_instance = InstalledInstance {
            id: crate::models::pick_instance_id(
                &state.instances.lock().unwrap_or_else(|e| e.into_inner()),
                None,
                &version_id,
            ),
            name: version_id.clone(),
            version_id: version_id.clone(),
            minecraft_version,
            loader,
            loader_version: String::new(),
            directory: game_dir.to_string_lossy().to_string(),
            minecraft_directory: minecraft_dir.to_string_lossy().to_string(),
            installed_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            total_playtime_seconds: 0,
            playtime_history: std::collections::HashMap::new(),
            last_played_at: None,
            launch_count: 0,
            java_path: None,
            min_ram_mb: None,
            max_ram_mb: None,
            jvm_args: None,
            always_offline: false,
            icon: None,
        };

        {
            let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
            instances.retain(|i| i.version_id != new_instance.version_id);
            instances.push(new_instance);
        }
        state.save_instances();

        logger::info(&app, &state, "LAUNCHER", &format!(
            "Registered previously untracked instance {} in instances.json",
            version_id
        ));
    }
    let (inst_jvm_args, inst_max_ram, inst_min_ram, inst_java_path) = {
        let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        instances
            .iter()
            .find(|i| i.version_id == version_id)
            .map(|i| (i.jvm_args.clone(), i.max_ram_mb, i.min_ram_mb, i.java_path.clone()))
            .unwrap_or((None, None, None, None))
    };

    let jvm_args_str = inst_jvm_args
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.settings.lock().unwrap_or_else(|e| e.into_inner()).jvm_args.clone());
    let max_ram = inst_max_ram.unwrap_or_else(|| state.settings.lock().unwrap_or_else(|e| e.into_inner()).max_ram_mb);
    let min_ram = inst_min_ram.unwrap_or_else(|| state.settings.lock().unwrap_or_else(|e| e.into_inner()).min_ram_mb);

    // Snapshot the instance's display info now, for the running-instances
    // list and per-instance console window title.
    let (inst_name, inst_mc_version, inst_loader) = {
        let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        instances
            .iter()
            .find(|i| i.version_id == version_id)
            .map(|i| {
                (
                    if i.name.trim().is_empty() { i.version_id.clone() } else { i.name.clone() },
                    i.minecraft_version.clone(),
                    i.loader.clone(),
                )
            })
            .unwrap_or_else(|| (version_id.clone(), version_id.clone(), "unknown".to_string()))
    };

    // Register this instance as "running" and give it a fresh console
    // *now* — right as Play is pressed — so the UI immediately reflects
    // that the game is starting up with zero delay.
    state.instance_logs.lock().unwrap_or_else(|e| e.into_inner()).insert(version_id.clone(), Vec::new());
    state.reset_instance_log_file(&version_id);
    {
        let mut running_instances = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
        running_instances.insert(
            version_id.clone(),
            RunningInstanceInfo {
                version_id: version_id.clone(),
                name: inst_name.clone(),
                minecraft_version: inst_mc_version.clone(),
                loader: inst_loader.clone(),
                pid: None,
                started_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                running: true,
            },
        );
    }
    {
        let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(inst) = instances.iter_mut().find(|i| i.version_id == version_id) {
            inst.last_played_at = Some(chrono::Local::now().to_rfc3339());
            inst.launch_count = inst.launch_count.saturating_add(1);
        }
    }
    state.save_instances();
    let _ = app.emit("instances-changed", ());
    let _ = app.emit("running-instances-changed", ());

    logger::info_for_instance(&app, &state, &version_id, "LAUNCHER", &format!(
        "Launching {} as {}{}...",
        version_id,
        username,
        if offline { " (offline)" } else { "" }
    ));

    // Resolve Account: if offline launch is selected, do NOT touch the network at all!
    let mc_account = if offline {
        if let Some(uuid) = active_mc_uuid {
            mc_launcher_core::account::Account::Offline {
                username: username.clone(),
                uuid,
            }
        } else {
            mc_launcher_core::account::Account::offline(&username)
        }
    } else if active_account_type == "microsoft" {
        // Online Microsoft launch: show status only for Microsoft accounts
        let status_id = version_id.clone();
        let _ = app.emit("launch-verify-status", &LaunchVerifyStatus {
            version_id: status_id.clone(),
            active: true,
            message: "Authenticating…".to_string(),
        });

        let app_timer = app.clone();
        let vid_timer = status_id.clone();
        let slow_timer = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let _ = app_timer.emit("launch-verify-status", &LaunchVerifyStatus {
                version_id: vid_timer,
                active: true,
                message: "Authenticating… (this may take a long time)".to_string(),
            });
        });

        let msa_res = crate::commands::msa::refresh_microsoft_login(&state, &active_account_id).await;
        slow_timer.abort();

        let _ = app.emit("launch-verify-status", &LaunchVerifyStatus {
            version_id: status_id.clone(),
            active: false,
            message: String::new(),
        });

        match msa_res {
            Ok((login, _updated)) => mc_launcher_core::account::Account::Microsoft {
                username: login.name,
                uuid: login.id,
                access_token: login.access_token,
            },
            Err(e) => {
                logger::warn_for_instance(
                    &app,
                    &state,
                    &version_id,
                    "LAUNCHER",
                    &format!("Could not refresh Microsoft session online ({e}) — continuing in offline mode"),
                );

                let _ = app.emit("toast-notification", &serde_json::json!({
                    "message": "Continuing without Microsoft authentication — launching in offline mode",
                    "type": "info"
                }));
                if let Some(uuid) = active_mc_uuid {
                    mc_launcher_core::account::Account::Offline {
                        username: username.clone(),
                        uuid,
                    }
                } else {
                    mc_launcher_core::account::Account::offline(&username)
                }
            }
        }
    } else if active_account_type == "elyby" {
        // Ely.by launch: refresh (or validate) the stored Yggdrasil-style
        // session, falling back to an offline launch if that fails —
        // same "don't block Play on the network" behavior as the
        // Microsoft branch above.
        match crate::commands::elyby::refresh_elyby_login(&state, &active_account_id).await {
            Ok(session) => mc_launcher_core::account::Account::Microsoft {
                username: session.username,
                uuid: session.uuid,
                access_token: session.access_token,
            },
            Err(e) => {
                logger::warn_for_instance(
                    &app,
                    &state,
                    &version_id,
                    "LAUNCHER",
                    &format!("Could not refresh Ely.by session online ({e}) — falling back to offline launch mode..."),
                );
                let _ = app.emit("toast-notification", &serde_json::json!({
                    "message": "Ely.by auth timed out / offline — launching in offline mode (skins won't load)",
                    "type": "info"
                }));
                if let Some(uuid) = active_mc_uuid {
                    mc_launcher_core::account::Account::Offline {
                        username: username.clone(),
                        uuid,
                    }
                } else {
                    mc_launcher_core::account::Account::offline(&username)
                }
            }
        }
    } else {
        mc_launcher_core::account::Account::offline(&username)
    };

    // If anything below fails before the game process actually spawns,
    // this flips the "starting" entry registered above back off instead
    // of leaving a phantom instance stuck showing as Running forever.
    // Cheap to call more than once and a no-op once the real pid lands
    // (see the `pid.is_none()` check) — called from every fallible step
    // between here and the actual spawn.
    let fail_cleanup = || {
        let mut running = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(info) = running.get_mut(&version_id) {
            if info.pid.is_none() {
                info.running = false;
            }
        }
        drop(running);
        let _ = app.emit("running-instances-changed", ());
    };

    let vid = version_id.clone();
    // `mc_dir` is where `versions/`, `libraries/`, and `assets/` live (the
    // shared default Minecraft directory) — this is what `Launcher` needs
    // to find and read the version's files, regardless of where this
    // instance's own game directory is.
    let mc_dir = minecraft_dir.clone();
    let dir = game_dir.clone();
    // Captured before `mc_account` is moved into the launch options below —
    // true only when we actually ended up with a live Ely.by session (not
    // one of the offline fallbacks above), since that's the only case
    // authlib-injector has anything valid to authenticate against.
    let needs_authlib_injector = active_account_type == "elyby"
        && !offline
        && matches!(mc_account, mc_launcher_core::account::Account::Microsoft { .. });
    let account_for_launch = mc_account;

    // Load the version metadata first (blocking, but fast — just reads the
    // version json off disk). We need it before we can figure out which
    // Java this instance actually requires.
    let version = {
        let load_res = {
            let mc_dir_for_version = mc_dir.clone();
            let vid_for_version = vid.clone();
            tokio::task::spawn_blocking(move || {
                let launcher = Launcher::new(&mc_dir_for_version);
                launcher.load_version(&vid_for_version)
            })
            .await
            .map_err(|e| { fail_cleanup(); format!("Launch task failed: {e}") })?
        };

        match load_res {
            Ok(v) => v,
            Err(e) => {
                let err_msg = e.to_string();
                let is_not_found = err_msg.contains("No such file") || err_msg.contains("os error 2");
                let target_vanilla = if is_not_found {
                    if is_likely_mc_version(&vid) {
                        Some(vid.clone())
                    } else if is_likely_mc_version(&inst_mc_version) {
                        Some(inst_mc_version.clone())
                    } else {
                        None
                    }
                } else {
                    None
                };

                if let Some(mc_ver) = target_vanilla {
                    logger::info_for_instance(&app, &state, &vid, "LAUNCHER", &format!(
                        "Version metadata missing for {mc_ver} ({err_msg}) — downloading fresh vanilla profile..."
                    ));
                    let mc_dir_for_fetch = mc_dir.clone();
                    let mc_ver_clone = mc_ver.clone();
                    let fetch_res = tokio::task::spawn_blocking(move || {
                        let vjson = mc_launcher_core::install::client::fetch_vanilla_version(&mc_ver_clone)?;
                        mc_launcher_core::install::client::write_version_json(&mc_dir_for_fetch, &vjson)?;
                        Ok::<_, mc_launcher_core::error::LauncherError>(vjson)
                    })
                    .await
                    .map_err(|e| { fail_cleanup(); format!("Vanilla fetch task failed: {e}") })?;

                    match fetch_res {
                        Ok(_) => {
                            // Also make sure this vanilla version is registered and unhidden
                            {
                                let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
                                if let Some(inst) = instances.iter_mut().find(|i| i.version_id == mc_ver) {
                                    if inst.installed_at.is_empty() {
                                        inst.installed_at = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
                                    }
                                }
                            }
                            state.save_instances();
                            {
                                let mut hidden = state.hidden_instances.lock().unwrap_or_else(|e| e.into_inner());
                                hidden.retain(|h| h != &mc_ver);
                            }
                            state.save_hidden_instances();

                            // Retry loading version
                            let mc_dir_retry = mc_dir.clone();
                            let vid_retry = vid.clone();
                            tokio::task::spawn_blocking(move || {
                                Launcher::new(&mc_dir_retry).load_version(&vid_retry)
                            })
                            .await
                            .map_err(|e| { fail_cleanup(); format!("Launch task failed: {e}") })?
                            .map_err(|e| { fail_cleanup(); format!("Failed to load version: {e}") })?
                        }
                        Err(fetch_err) => {
                            fail_cleanup();
                            return Err(format!("Failed to load version and could not fetch vanilla profile: {fetch_err}"));
                        }
                    }
                } else {
                    fail_cleanup();
                    return Err(format!("Failed to load version: {e}"));
                }
            }
        }
    };

    // "Play" verifies libraries/assets/the client jar before every launch
    // and repairs anything missing or corrupted (e.g. a checksum mismatch
    // from a bad download earlier); "Launch Offline" — either chosen for
    // this one launch or via "Always Launch Offline" — skips this and
    // starts immediately from whatever's already on disk, no network
    // needed. `install_version_files` is the same pass the installer runs,
    // so anything already valid is skipped instantly; only missing/broken
    // files actually hit the network.
    // Held for the whole verify/download pass (dropped at the end of this
    // block) so "Close launcher when game starts" can't fire mid-download.
    //
    // Incomplete instances (client jar missing from `versions/`) must be
    // repaired even when launching offline / "Always Launch Offline" is on:
    // the verify pass is the only thing that downloads the jar, and the game
    // cannot start without it. Modern Forge bootstraps load Minecraft through
    // their own module layer and don't put the client jar on the classpath,
    // so a missing jar there doesn't force a network pass.
    let client_jar_missing = {
        let manages_jar = matches!(
            version.main_class.as_deref(),
            Some("cpw.mods.bootstraplauncher.BootstrapLauncher")
                | Some("net.minecraftforge.bootstrap.ForgeBootstrap")
        );
        if manages_jar {
            false
        } else {
            version
                .jar
                .as_deref()
                .or(version.id.as_deref())
                .map(|id| !mc_dir.join("versions").join(id).join(format!("{id}.jar")).is_file())
                .unwrap_or(false)
        }
    };
    if offline && client_jar_missing {
        logger::info_for_instance(&app, &state, &vid, "LAUNCHER", &format!(
            "Client jar for {} is missing — downloading it before launching (even in offline mode)", vid
        ));
    }
    let run_verify = !offline || client_jar_missing;
    let mut _verify_guard = if run_verify { Some(crate::state::ActiveDownloadGuard::new(&app)) } else { None };
    if run_verify {
        logger::info_for_instance(&app, &state, &vid, "LAUNCHER", &format!(
            "Verifying files for {} before launch...", vid
        ));
        let status_id = vid.clone();
        let _ = app.emit("launch-verify-status", &LaunchVerifyStatus {
            version_id: status_id.clone(),
            active: true,
            message: "Checking files…".to_string(),
        });

        let mc_dir_for_verify = mc_dir.clone();
        let version_for_verify = version.clone();
        let app_for_verify = app.clone();
        let vid_for_verify = vid.clone();
        // Unique id so a verify pass never collides with a concurrent
        // instance install's own download card — reuses the same
        // `DownloadProgressInfo`/`download-progress` event the installer
        // uses, so when this pass actually has to fetch something it shows
        // up in the Downloads widget exactly like any other install.
        let download_id = format!("launch-verify-{vid}");
        let verify_result_handle = tokio::task::spawn_blocking(move || {
            let mut downloading_started = false;
            let mut downloaded_bytes: u64 = 0;
            let mut per_label_received: HashMap<String, u64> = HashMap::new();
            let mut current_stage = "Checking files".to_string();
            let mut last_status_emit = std::time::Instant::now() - std::time::Duration::from_secs(1);

            let mut reporter = |event: ProgressEvent| {
                match &event {
                    ProgressEvent::StageStarted { stage } => {
                        current_stage = match stage {
                            mc_launcher_core::progress::InstallStage::DownloadLibraries => "Checking files",
                            mc_launcher_core::progress::InstallStage::DownloadAssets => "Checking files",
                            mc_launcher_core::progress::InstallStage::ExtractNatives => "Preparing natives",
                            mc_launcher_core::progress::InstallStage::Verify => "Checking files",
                            _ => "Checking files",
                        }.to_string();
                        // Only worth telling the user about while nothing's
                        // actually downloading yet — once real downloads are
                        // in progress the per-file status below is more
                        // useful than the stage name.
                        if !downloading_started && last_status_emit.elapsed().as_millis() > 150 {
                            last_status_emit = std::time::Instant::now();
                            let _ = app_for_verify.emit("launch-verify-status", &LaunchVerifyStatus {
                                version_id: vid_for_verify.clone(),
                                active: true,
                                message: format!("{current_stage}…"),
                            });
                        }
                    }
                    ProgressEvent::TaskStarted { label, .. } => {
                        if !downloading_started {
                            downloading_started = true;
                            let _ = app_for_verify.emit("launch-verify-status", &LaunchVerifyStatus {
                                version_id: vid_for_verify.clone(),
                                active: true,
                                message: "Downloading missing files…".to_string(),
                            });
                        }
                        let info = DownloadProgressInfo {
                            id: download_id.clone(),
                            label: vid_for_verify.clone(),
                            minecraft_version: vid_for_verify.clone(),
                            loader: String::new(),
                            stage: current_stage.clone(),
                            current_file: label.clone(),
                            active_files: vec![ActiveFileProgress { name: label.clone(), percent: None }],
                            downloaded_bytes,
                            total_bytes: None,
                            percent: 0.0,
                            speed_bps: 0.0,
                            eta_seconds: None,
                            status: "downloading".to_string(),
                            message: None,
                        };
                        let _ = app_for_verify.emit("download-progress", &info);
                    }
                    ProgressEvent::BytesReceived { label, received, total } => {
                        let prev = per_label_received.insert(label.clone(), *received).unwrap_or(0);
                        downloaded_bytes = downloaded_bytes.saturating_add(received.saturating_sub(prev));
                        if last_status_emit.elapsed().as_millis() > 100 {
                            last_status_emit = std::time::Instant::now();
                            let pct = total.map(|t| if t > 0 { (*received as f64 / t as f64 * 100.0).clamp(0.0, 100.0) } else { 0.0 });
                            let info = DownloadProgressInfo {
                                id: download_id.clone(),
                                label: vid_for_verify.clone(),
                                minecraft_version: vid_for_verify.clone(),
                                loader: String::new(),
                                stage: current_stage.clone(),
                                current_file: label.clone(),
                                active_files: vec![ActiveFileProgress { name: label.clone(), percent: pct }],
                                downloaded_bytes,
                                total_bytes: None,
                                percent: pct.unwrap_or(0.0),
                                speed_bps: 0.0,
                                eta_seconds: None,
                                status: "downloading".to_string(),
                                message: None,
                            };
                            let _ = app_for_verify.emit("download-progress", &info);
                        }
                    }
                    ProgressEvent::TaskFinished { label } => {
                        if downloading_started {
                            let info = DownloadProgressInfo {
                                id: download_id.clone(),
                                label: vid_for_verify.clone(),
                                minecraft_version: vid_for_verify.clone(),
                                loader: String::new(),
                                stage: current_stage.clone(),
                                current_file: label.clone(),
                                active_files: Vec::new(),
                                downloaded_bytes,
                                total_bytes: None,
                                percent: 0.0,
                                speed_bps: 0.0,
                                eta_seconds: None,
                                status: "downloading".to_string(),
                                message: None,
                            };
                            let _ = app_for_verify.emit("download-progress", &info);
                        }
                    }
                    ProgressEvent::TaskSkipped { .. } => {}
                    // This reporter only ever wraps `install_version_files`
                    // (library/asset verification before launch), which
                    // never emits installer output — but the match still
                    // needs to be exhaustive against the shared enum.
                    ProgressEvent::InstallerOutputLine { .. } => {}
                }
            };
            let result = mc_launcher_core::install::client::install_version_files(
                &version_for_verify,
                &mc_dir_for_verify,
                &mut reporter,
            );
            (result, downloading_started, downloaded_bytes)
        });
        let (result, downloading_started, downloaded_bytes) = match verify_result_handle.await {
            Ok(res) => res,
            Err(e) => {
                logger::warn_for_instance(&app, &state, &vid, "LAUNCHER", &format!(
                    "Verification task failed ({e}) — automatically launching offline"
                ));
                let _ = app.emit("toast-notification", &serde_json::json!({
                    "message": "Verification failed / no internet — launching in offline mode",
                    "type": "info"
                }));
                (Ok(()), false, 0)
            }
        };

        // Whatever happens next (success, failure, or nothing downloaded
        // at all), the verify phase is over — this is the frontend's cue
        // to stop showing the status line and to start the "is the launch
        // actually hung?" timeout, which deliberately never runs during
        // this pass.
        let _ = app.emit("launch-verify-status", &LaunchVerifyStatus {
            version_id: status_id.clone(),
            active: false,
            message: String::new(),
        });
        // Verify/download pass is over — release the "downloading" marker.
        _verify_guard = None;
        if downloading_started {
            logger::info_for_instance(&app, &state, &vid, "LAUNCHER", &format!(
                "Downloaded {} bytes of missing/updated libraries & assets", downloaded_bytes
            ));
            let final_status = if result.is_ok() { "completed" } else { "error" };
            let _ = app.emit("download-progress", &DownloadProgressInfo {
                id: format!("launch-verify-{vid}"),
                label: vid.clone(),
                minecraft_version: vid.clone(),
                loader: String::new(),
                stage: "Done".to_string(),
                current_file: String::new(),
                active_files: Vec::new(),
                downloaded_bytes,
                total_bytes: None,
                percent: 100.0,
                speed_bps: 0.0,
                eta_seconds: Some(0),
                status: final_status.to_string(),
                message: if result.is_ok() { None } else { Some("Verification failed".to_string()) },
            });
        }

        if let Err(e) = &result {
            if client_jar_missing {
                fail_cleanup();
                return Err(format!(
                    "This instance is missing its game jar and it could not be downloaded ({e}). Check your internet connection and try again."
                ));
            }
        }
        if let Err(e) = result {
            logger::warn_for_instance(&app, &state, &vid, "LAUNCHER", &format!(
                "File verification error ({e}) — continuing in offline mode"
            ));
            let _ = app.emit("toast-notification", &serde_json::json!({
                "message": "Verification failed — launching in offline mode",
                "type": "info"
            }));
        }
    }

    // Check if the user cancelled the launch during verification
    {
        let is_running = state.running_instances.lock().unwrap_or_else(|e| e.into_inner())
            .get(&vid)
            .map(|i| i.running)
            .unwrap_or(false);
        if !is_running {
            fail_cleanup();
            return Err("Launch cancelled by user".to_string());
        }
    }

    // This version's own libraries tell us definitively whether it uses
    // LWJGL2 (pre-1.13, groupId `org.lwjgl.lwjgl`, artifact `lwjgl`)
    // rather than LWJGL3 — cheaper and more reliable than guessing from
    // the Minecraft version string, since some loaders (old Forge builds)
    // shift which libraries are pulled in. Checked here, right after
    // `version` loads and before it's moved into the launch-command
    // closure further down.
    let uses_lwjgl2 = version.libraries.iter().any(|lib| {
        lib.name.starts_with("org.lwjgl.lwjgl:lwjgl:")
            || lib.name.starts_with("org.lwjgl:lwjgl:2.")
    });

    // On Linux, LWJGL2 always shells out to the `xrandr` binary to list
    // display modes — even when the compositor is Wayland, since it goes
    // through XWayland's X11 protocol either way. If `xrandr` isn't
    // installed the call comes back empty and LWJGL2 crashes immediately
    // with an opaque ArrayIndexOutOfBoundsException deep in native code.
    // Most Wayland desktops (GNOME, KDE, Hyprland, Sway, etc.) don't ship
    // it by default, so this is the single most common reason an old
    // Forge/vanilla instance won't start on modern Linux. Catch it here
    // with a clear, actionable message instead of letting the game crash
    // and only explaining it after the fact in the crash dialog.
    #[cfg(target_os = "linux")]
    if uses_lwjgl2 {
        // Cached after the first check so relaunching the same (or another)
        // LWJGL2 instance later in this session doesn't shell out to
        // `which` again every single time — `xrandr`'s presence can't
        // change without a launcher restart anyway. This is the only place
        // in the launcher that ever touches `xrandr`/`which` at all: LWJGL3
        // versions (i.e. every current/modern Minecraft version) skip this
        // whole block entirely via `uses_lwjgl2` above.
        let has_xrandr = std::process::Command::new("which")
            .arg("xrandr")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !has_xrandr {
            fail_cleanup();
            return Err(
                "This version needs the `xrandr` command, which isn't installed. \
                 It's a small system package (not part of this launcher) — install it for your distribution:\n\
                 \u{2022} Arch / CachyOS / Manjaro: sudo pacman -S xorg-xrandr\n\
                 \u{2022} Debian / Ubuntu / Linux Mint: sudo apt install x11-xserver-utils\n\
                 \u{2022} Fedora / RHEL / CentOS: sudo dnf install xrandr\n\
                 \u{2022} openSUSE: sudo zypper install xrandr\n\
                 \u{2022} Alpine Linux: sudo apk add xrandr\n\
                 \u{2022} Void Linux: sudo xbps-install -S xrandr\n\
                 This is needed even under Wayland, since this old Minecraft version (LWJGL2) always talks to X11/XWayland for display info."
                    .to_string(),
            );
        }
    }

    // Smart Java Detection: use the user's manually-selected Java if one is
    // set in Settings, otherwise figure out which Java major version this
    // instance needs, reuse a matching install if we have one, or download
    // it automatically (via Azul) into the managed java/ folder — unless
    // this is an offline launch, in which case a missing Java fails fast
    // with a clear message instead of silently reaching out to the
    // network anyway (which is exactly what "Launch Offline" is supposed
    // to avoid).
    let java_executable = {
        let _ = app.emit("launch-status-update", &serde_json::json!({
            "version_id": vid,
            "message": "Setting up Java…"
        }));
        crate::commands::java::ensure_java_for_instance(&app, &state, &version, inst_java_path.as_deref(), offline)
            .await
            .map_err(|e| { fail_cleanup(); format!("Java setup failed: {e}") })?
    };

    // On Windows, Minecraft must be launched using javaw.exe (never java.exe)
    // so Discord and system utilities properly recognize the game window
    // and no stray console window is spawned.
    let java_executable = if cfg!(target_os = "windows") {
        if java_executable
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case("java.exe"))
            .unwrap_or(false)
        {
            let javaw = java_executable.with_file_name("javaw.exe");
            if javaw.is_file() {
                javaw
            } else {
                java_executable
            }
        } else {
            java_executable
        }
    } else {
        java_executable
    };

    // Check if the user cancelled the launch during Java setup
    {
        let is_running = state.running_instances.lock().unwrap_or_else(|e| e.into_inner())
            .get(&vid)
            .map(|i| i.running)
            .unwrap_or(false);
        if !is_running {
            fail_cleanup();
            return Err("Launch cancelled by user".to_string());
        }
    }

    logger::info_for_instance(&app, &state, &version_id, "LAUNCHER", &format!(
        "Using Java: {}", java_executable.display()
    ));
    let java_exe_for_probe = java_executable.clone();

    let _ = app.emit("launch-status-update", &serde_json::json!({
        "version_id": &version_id,
        "message": "Building launch command…"
    }));

    // Build launch command in blocking context
    let launch_cmd = tokio::task::spawn_blocking(move || {
        // Rooted at `mc_dir` so libraries/assets/natives are resolved from
        // the shared default Minecraft directory...
        let launcher = Launcher::new(&mc_dir);
        launcher
            .build_launch_command_from_version(
                &version,
                LaunchOptions {
                    account: account_for_launch,
                    java_executable: Some(java_executable),
                    // ...while `--gameDir` (and the process's working
                    // directory, set further down) points at `dir`, this
                    // instance's own directory, so mods, saves,
                    // resourcepacks, config, and logs live there — the
                    // default location, or the custom path chosen at
                    // install time.
                    game_directory: Some(dir.clone()),
                    ..Default::default()
                },
            )
            .map_err(|e| format!("Failed to build launch command: {e}"))
    })
    .await
    .map_err(|e| { fail_cleanup(); format!("Launch task failed: {e}") })?
    .map_err(|e| { fail_cleanup(); e })?;

    // Build JVM arguments
    let mut args: Vec<String> = Vec::new();
    // Never ask the JVM for more heap than the machine can give: on a small
    // (e.g. 2–3 GB, no-swap) Linux box a 4 GB -Xmx starves the launcher's own
    // WebView of memory, which shows up as a frozen UI.
    let (max_ram, min_ram) = match clamp_heap_to_system_ram(max_ram, min_ram) {
        Some((mx, mn)) => {
            logger::warn_for_instance(&app, &state, &version_id, "LAUNCHER", &format!(
                "Requested heap ({max_ram} MB max / {min_ram} MB min) is too large for this machine's RAM — using {mx} MB max / {mn} MB min"
            ));
            (mx, mn)
        }
        None => (max_ram, min_ram),
    };
    args.push(format!("-Xmx{}m", max_ram));
    args.push(format!("-Xms{}m", min_ram));
    // Deliberately NOT forcing java.net.preferIPv4Stack/preferIPv6Addresses
    // here: that would make the game itself unable to reach IPv4-only or
    // IPv6-only multiplayer servers depending on which way it was pinned.
    // Leave Java's default dual-stack behavior (tries both, uses whichever
    // resolves/connects) so the game works regardless of which protocol the
    // player's network or the server they're joining actually uses.
    args.push("-Ddiscordfix=net.minecraft.client.main.Main".to_string());
    // Ely.by accounts need authlib-injector so the game fetches
    // skins/capes/session validation from Ely.by instead of Mojang — this
    // is what actually makes an Ely.by skin/cape show up in-game.
    // Skipped when we fell back to an offline launch above (no session
    // to validate against Ely.by in that case).
    if needs_authlib_injector {
        match crate::commands::elyby::ensure_authlib_injector(&app, &state).await {
            Ok(jar_path) => {
                args.push(format!("-javaagent:{}=ely.by", jar_path.display()));
            }
            Err(e) => {
                logger::warn_for_instance(&app, &state, &version_id, "LAUNCHER", &format!(
                    "Could not prepare authlib-injector ({e}) — launching without it, skins/capes won't load"
                ));
                let _ = app.emit("toast-notification", &serde_json::json!({
                    "message": "Couldn't download authlib-injector — Ely.by skins won't show this launch",
                    "type": "info"
                }));
            }
        }
    }
    let mut user_jvm_args: Vec<String> = jvm_args_str.split_whitespace().map(String::from).collect();
    // ZGC is the default garbage collector. It's skipped if the user already
    // picked a collector (any -XX:+Use…GC flag) or switched ZGC off
    // explicitly, and on Java older than 15, which doesn't support it and
    // would refuse to start with an unrecognized-option error.
    let user_chose_gc = user_jvm_args.iter().any(|a| {
        (a.starts_with("-XX:+Use") && a.ends_with("GC")) || a.starts_with("-XX:-UseZGC")
    });
    let zgc_default_enabled = state.settings.lock().unwrap_or_else(|e| e.into_inner()).default_zgc_enabled;
    if !user_chose_gc && !zgc_default_enabled {
        logger::info_for_instance(&app, &state, &version_id, "LAUNCHER",
            "Default ZGC is switched off in JVM Arguments — using Java's default garbage collector");
    }
    if !user_chose_gc && zgc_default_enabled {
        let probe_exe = java_exe_for_probe.clone();
        let java_major = tokio::task::spawn_blocking(move || crate::commands::java::probe_java_major(&probe_exe))
            .await
            .ok()
            .flatten();
        match java_major {
            Some(m) if m >= 15 => {
                user_jvm_args.insert(0, "-XX:+UseZGC".to_string());
                logger::info_for_instance(&app, &state, &version_id, "LAUNCHER", &format!(
                    "Using ZGC garbage collector by default (Java {m})"
                ));
            }
            Some(m) => {
                logger::info_for_instance(&app, &state, &version_id, "LAUNCHER", &format!(
                    "Java {m} doesn't support ZGC — using its default garbage collector"
                ));
            }
            None => {
                logger::info_for_instance(&app, &state, &version_id, "LAUNCHER",
                    "Couldn't detect the Java version — skipping the ZGC default");
            }
        }
    }
    args.extend(user_jvm_args);
    args.extend(launch_cmd.args.clone());

    // Quick Play: Direct join into a singleplayer world or multiplayer server
    if let Some(ref world_name) = quick_play_singleplayer {
        if !world_name.trim().is_empty() {
            args.push("--quickPlaySingleplayer".to_string());
            args.push(world_name.trim().to_string());
        }
    } else if let Some(ref server_address) = quick_play_multiplayer {
        if !server_address.trim().is_empty() {
            args.push("--quickPlayMultiplayer".to_string());
            args.push(server_address.trim().to_string());
        }
    }

    // Debug-only, and subject to two Privacy settings:
    //  - "Hide Launch Command from Logs" skips this line entirely
    //  - "Redact Auth Tokens in Logs" strips the offline session's
    //    --accessToken/--uuid values out of what's left
    let (hide_cmd, auto_open_console) = state.settings.lock()
        .map(|s| (s.hide_launch_command, s.auto_open_console_on_launch))
        .unwrap_or((true, false));
    let command_line = format!(
        "Command: {} {}",
        launch_cmd.executable.display(),
        logger::redact_sensitive(&state, &args.join(" "))
    );
    if !hide_cmd {
        logger::debug(&app, &state, "LAUNCHER", &command_line);
    }
    // "Auto-open console when launching" is an explicit ask to see
    // everything about this launch, including the command — so it always
    // shows in that instance's own console regardless of the Privacy
    // settings above. Deliberately does NOT go through the shared
    // launcher log file/main log viewer (unlike `info_for_instance`) —
    // only this instance's own console gets it, so "Hide Launch Command
    // from Logs" still holds everywhere else. Auth tokens are still
    // redacted per "Redact Auth Tokens in Logs" via `redact_sensitive`
    // either way.
    if auto_open_console {
        let entry = crate::models::LogEntry::new("INFO", "LAUNCHER", &command_line);
        state.push_instance_log(&version_id, entry.clone());
        let _ = app.emit(
            "instance-log",
            &crate::models::InstanceLogEvent { version_id: version_id.clone(), entry },
        );
    }

    // Spawn the game process. Intentionally use `game_dir` (the instance's
    // own root, e.g. `.minecraft`) as the working directory instead of
    // whatever `launch_cmd.working_dir` reports — Minecraft creates
    // saves/, resourcepacks/, mods/, logs/, config/, etc. relative to the
    // process's current directory, and those belong alongside `versions/`
    // at the instance root, not inside `versions/<id>/`.
    // Windows' CreateProcess caps the whole command line at 32,767 chars.
    // Big modded instances (long classpath) can exceed it and fail with
    // "filename or extension is too long" (os error 206). Java 9+ supports
    // `@argfile`, so spill the arguments into a file when we're close to
    // the limit. (Java 8 doesn't understand @argfile, but it also can't be
    // helped there — and the limit is rarely hit with those older versions.)
    #[cfg(target_os = "windows")]
    {
        let total_len: usize = args.iter().map(|a| a.len() + 3).sum::<usize>()
            + launch_cmd.executable.to_string_lossy().len();
        if total_len > 30_000 {
            let mut content = String::new();
            for a in &args {
                content.push('"');
                for ch in a.chars() {
                    match ch {
                        '\\' => content.push_str("\\\\"),
                        '"' => content.push_str("\\\""),
                        '\n' => content.push_str("\\n"),
                        '\r' => {}
                        c => content.push(c),
                    }
                }
                content.push_str("\"\n");
            }
            let argfile = game_dir.join(".zero_launch_args.txt");
            if std::fs::write(&argfile, content).is_ok() {
                args = vec![format!("@{}", argfile.to_string_lossy())];
            }
        }
    }
    // `current_dir` pointing at a missing folder makes spawn fail with the
    // same "No such file or directory" as a missing executable.
    let _ = std::fs::create_dir_all(&game_dir);
    let mut launch_command = tokio::process::Command::new(&launch_cmd.executable);
    launch_command
        .args(&args)
        .current_dir(&game_dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        // CREATE_BREAKAWAY_FROM_JOB: some environments (including, in
        // practice, some WebView2/Tauri setups) put the launcher process
        // in a Windows Job Object that's configured to kill every process
        // in the job when the job's last handle closes. Without breaking
        // away, quitting the launcher could take the game process down
        // with it even though we never asked it to. Breaking away means
        // the game process is only ever ended by the OS/user/itself, not
        // as a side effect of the launcher exiting.
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x01000000;
        launch_command.creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB);
    }
    #[cfg(unix)]
    {
        // Put the game in its own process group so it isn't tied to the
        // launcher's — same intent as CREATE_BREAKAWAY_FROM_JOB above:
        // the launcher quitting (or its window/session ending) shouldn't
        // signal or take down the game process with it. tokio's
        // `Command::process_group` is inherent (no extra trait import
        // needed, unlike std's `CommandExt`).
        launch_command.process_group(0);
        // Set argv[0] to "Minecraft" so system monitors (GNOME System
        // Monitor, KSysGuard, htop, etc.) that read /proc/<pid>/comm or
        // argv[0] show "Minecraft" rather than "java" or the launcher's
        // own process name. This is purely cosmetic — the actual binary
        // executed is still the Java JVM resolved above.
        launch_command.arg0("Minecraft");

        // Strip AppImage and desktop launch tracking environment variables
        // so that Linux desktop environments, docks, and system monitors do
        // NOT associate the spawned Minecraft JVM process with ZeroLauncher's
        // AppImage container or launcher icon.
        launch_command.env_remove("APPIMAGE");
        launch_command.env_remove("APPDIR");
        launch_command.env_remove("ARGV0");
        launch_command.env_remove("OWD");
        launch_command.env_remove("DESKTOP_STARTUP_ID");
        launch_command.env_remove("GIO_LAUNCHED_DESKTOP_FILE");
        launch_command.env_remove("GIO_LAUNCHED_DESKTOP_FILE_PID");
        launch_command.env_remove("BAMF_DESKTOP_FILE_HINT");
    }
    let _ = app.emit("launch-status-update", &serde_json::json!({
        "version_id": &version_id,
        "message": "Spawning game process…"
    }));
    let mut child = match launch_command.spawn() {
        Ok(c) => c,
        // ERROR_ACCESS_DENIED: the launcher's Job Object doesn't allow
        // breakaway, so CREATE_BREAKAWAY_FROM_JOB makes CreateProcess fail.
        // Retry without it rather than refusing to start the game.
        #[cfg(target_os = "windows")]
        Err(e) if e.raw_os_error() == Some(5) => {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            launch_command.creation_flags(CREATE_NO_WINDOW);
            launch_command
                .spawn()
                .map_err(|e| { fail_cleanup(); format!("Failed to start game: {e}") })?
        }
        Err(e) => {
            fail_cleanup();
            return Err(describe_spawn_failure(&e, &launch_cmd.executable, &game_dir));
        }
    };

    // Trim launcher heap memory immediately so Minecraft gets maximum free RAM
    crate::commands::trim_memory();

    // Mark this instance as running (kept in the map after exit too, with
    // `running: false`, so its console history stays reachable this
    // session).
    let pid = child.id();
    let name_done = inst_name.clone();
    let loader_done = inst_loader.clone();
    {
        let mut running_instances = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
        running_instances.insert(
            version_id.clone(),
            RunningInstanceInfo {
                version_id: version_id.clone(),
                name: inst_name,
                minecraft_version: inst_mc_version,
                loader: inst_loader,
                pid,
                started_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                running: true,
            },
        );
    }
    // Console history for this run was already initialized right when the
    // instance was registered as "starting" earlier in this function —
    // don't reset it here, or every log line from Java setup/file
    // verification would be wiped right as the game actually starts.
    // Persist immediately: if the launcher is quit right after this (the
    // game process itself keeps running, detached — see the spawn flags
    // above), the next launch needs `running_instances.json` on disk to
    // know this instance is still out there.
    state.save_running_instances();
    let _ = app.emit("running-instances-changed", ());
    let _ = app.emit("instance-process-started", &version_id);
    crate::commands::trim_memory();

    // Settings → Window Behavior → "When launching a game". These were
    // previously only ever saved/loaded from Settings and never actually
    // applied anywhere.
    {
        let (close_on_launch, minimize_on_launch, smart_close) = {
            let s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
            (s.close_after_launch, s.minimize_on_launch, s.smart_close_on_launch)
        };
        if close_on_launch {
            // Never close while libraries/assets (or any install) are still
            // downloading — wait for them to finish, then apply the close.
            // Gives up after a long safety timeout so the setting can't
            // silently stop working.
            const POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(500);
            const DOWNLOAD_MAX_WAIT: std::time::Duration = std::time::Duration::from_secs(60 * 60);
            // Smart mode: wait until the user has stepped away from the
            // launcher (no mouse/keyboard activity for a bit), capped so a
            // perpetually "busy" launcher still closes eventually.
            const IDLE_THRESHOLD: std::time::Duration = std::time::Duration::from_secs(2);
            const SMART_MAX_WAIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);
            let app_close = app.clone();
            let vid_close = version_id.clone();
            tokio::spawn(async move {
                let started = std::time::Instant::now();
                let mut smart_started: Option<std::time::Instant> = None;
                loop {
                    let state_c = app_close.state::<AppState>();
                    // If the game already exited, there's nothing to close for.
                    let still_running = state_c
                        .running_instances
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get(&vid_close)
                        .map(|r| r.running)
                        .unwrap_or(false);
                    if !still_running {
                        return;
                    }
                    let downloading = state_c.active_downloads.load(std::sync::atomic::Ordering::SeqCst) > 0
                        && started.elapsed() < DOWNLOAD_MAX_WAIT;
                    if !downloading {
                        if !smart_close {
                            if let Some(window) = app_close.get_webview_window("main") {
                                let _ = window.close();
                            }
                            return;
                        }
                        let since = *smart_started.get_or_insert_with(std::time::Instant::now);
                        let idle_for = state_c.last_activity_at.lock().unwrap_or_else(|e| e.into_inner()).elapsed();
                        if idle_for >= IDLE_THRESHOLD || since.elapsed() >= SMART_MAX_WAIT {
                            if let Some(window) = app_close.get_webview_window("main") {
                                let _ = window.close();
                            }
                            return;
                        }
                    }
                    tokio::time::sleep(POLL_INTERVAL).await;
                }
            });
        } else if minimize_on_launch {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.minimize();
            }
        }
    }

    logger::info_for_instance(&app, &state, &version_id, "LAUNCHER", "Game process started!");

    // Capture stdout
    if let Some(stdout) = child.stdout.take() {
        let app_out = app.clone();
        let vid_out = version_id.clone();
        tokio::spawn(async move {
            let reader = BufReader::new(stdout);
            let mut lines = reader.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let entry = LogEntry::new("INFO", "GAME", &line);
                let state_out = app_out.state::<AppState>();
                state_out.push_instance_log(&vid_out, entry.clone());
                let _ = app_out.emit("log-entry", &entry);
                let _ = app_out.emit("instance-log", &InstanceLogEvent { version_id: vid_out.clone(), entry });

                // Live-tick the Game Advancements stat the moment the game
                // log announces one, instead of only finding out once the
                // session ends and the save files get rescanned. Deduped
                // per-instance on the normalized message (not the raw
                // line) since the server thread's announcement and its
                // chat-thread echo have different prefixes but the same
                // underlying message — both should count as one.
                if is_advancement_log_line(&line) {
                    let key = extract_advancement_message(&line);
                    if state_out.record_advancement_line(&vid_out, key) {
                        let _ = app_out.emit(
                            "game-advancement",
                            &AdvancementEvent { version_id: vid_out.clone(), line: line.clone() },
                        );
                    }
                }
            }
        });
    }

    // Capture stderr
    if let Some(stderr) = child.stderr.take() {
        let app_err = app.clone();
        let vid_err = version_id.clone();
        tokio::spawn(async move {
            let reader = BufReader::new(stderr);
            let mut lines = reader.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let entry = LogEntry::new("ERROR", "GAME", &line);
                let state_err = app_err.state::<AppState>();
                state_err.push_instance_log(&vid_err, entry.clone());
                let _ = app_err.emit("log-entry", &entry);
                let _ = app_err.emit("instance-log", &InstanceLogEvent { version_id: vid_err.clone(), entry });
            }
        });
    }

    // Wait for process in background
    let app_done = app.clone();
    let vid_done = version_id.clone();
    let game_dir_done = game_dir.clone();
    let child_pid = pid;
    tokio::spawn(async move {
        let status = child.wait().await;
        let exit_code = match &status {
            Ok(s) => s.code().or_else(|| fatal_signal(s)),
            Err(_) => None,
        };
        let msg = match status {
            Ok(s) => format!("Game exited with status: {s}"),
            Err(e) => format!("Game process error: {e}"),
        };
        let entry = LogEntry::new("INFO", "LAUNCHER", &msg);
        let state_done = app_done.state::<AppState>();
        state_done.push_instance_log(&vid_done, entry.clone());
        let _ = app_done.emit("log-entry", &entry);
        let _ = app_done.emit("instance-log", &InstanceLogEvent { version_id: vid_done.clone(), entry });

        // Flip this instance's running flag off if it is still the same process
        // (if the user force-relaunched the instance, another newer process may now
        // be running under this version_id with a different pid).
        let (still_current_process, started_at_for_playtime) = {
            let mut running = state_done.running_instances.lock().unwrap_or_else(|e| e.into_inner());
            let info = running.get_mut(&vid_done);
            let started_at = info.as_ref().map(|i| i.started_at.clone());
            let is_match = match (info.as_ref().and_then(|i| i.pid), child_pid) {
                (Some(current), Some(exited)) => current == exited,
                _ => true,
            };
            if is_match {
                if let Some(info) = info {
                    info.running = false;
                }
            }
            (is_match, started_at)
        };
        if let Some(started_at) = started_at_for_playtime {
            accumulate_playtime(&state_done, &vid_done, &started_at);
        }
        if still_current_process {
            state_done.save_running_instances();
            let _ = app_done.emit("instances-changed", ());
            let _ = app_done.emit("running-instances-changed", ());
        }
        let _ = app_done.emit("game-exited", &msg);

        // Try to diagnose a crash from this instance's console history.
        // Entirely heuristic/offline — see crash_analysis.rs.
        let log_lines: Vec<String> = state_done
            .instance_logs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&vid_done)
            .map(|entries| entries.iter().map(|e| e.message.clone()).collect())
            .unwrap_or_default();

        let crashed = if let Some(report) = crate::commands::crash_analysis::analyze(
            &vid_done,
            &name_done,
            &game_dir_done,
            &loader_done,
            exit_code,
            &log_lines,
        ) {
            // With the window closed to tray nobody hears the event, so keep
            // the report for the new window to collect when it starts.
            if app_done.get_webview_window("main").is_none() {
                if let Ok(mut pending) = crate::commands::crash_analysis::PENDING.lock() {
                    *pending = Some(report.clone());
                }
            }
            let _ = app_done.emit("game-crashed", &report);
            true
        } else {
            false
        };

        // Settings → Window Behavior → "On Minecraft Close". When the game
        // crashed, always restore the launcher from tray so the user sees the
        // crash report (and doesn't get the launcher quit out from under it).
        if crashed {
            crate::show_or_recreate_main_window(&app_done);
        } else {
            apply_on_game_close_action(&app_done);
        }
    });

    Ok(())
}

/// On Linux/macOS a segfault or abort has no exit code, only a signal. Report
/// those as crashes (128 + signal). SIGKILL/SIGTERM are left out, because
/// that is how the game is stopped on purpose.
fn fatal_signal(status: &std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        // SIGILL, SIGABRT, SIGBUS (7 Linux, 10 macOS), SIGFPE, SIGSEGV
        status.signal().filter(|s| [4, 6, 7, 8, 10, 11].contains(s)).map(|s| 128 + s)
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}

/// Recognizes a vanilla/Forge/Fabric game-log line announcing that a
/// player just earned an advancement, reached a goal, or completed a
/// challenge, e.g.:
///   `[12:34:56] [Server thread/INFO]: Steve has made the advancement [Stone Age]`
///   `[12:34:56] [Server thread/INFO]: Steve has reached the goal [Getting an Upgrade]`
///   `[12:34:56] [Server thread/INFO]: Steve has completed the challenge [Diamonds!]`
/// Matches regardless of which thread logged it — the same announcement
/// commonly gets logged twice, once from the server thread and again as
/// it's echoed back through the chat/client thread; `extract_advancement_message`
/// below is what collapses those two copies into a single count.
fn is_advancement_log_line(line: &str) -> bool {
    line.contains("has made the advancement")
        || line.contains("has reached the goal")
        || line.contains("has completed the challenge")
}

/// Strips a game-log line down to just its message — dropping the
/// `[HH:MM:SS] [ThreadName/LEVEL]: ` prefix, and a leading `[CHAT]` /
/// `[Not Secure]`-style tag some setups add to the chat-mirrored copy of
/// an advancement announcement — so the server-thread announcement and
/// its chat echo normalize to the same text even though their prefixes
/// differ. Used as the dedupe key in `AppState::record_advancement_line`
/// so both copies of one advancement count as a single advancement.
fn extract_advancement_message(line: &str) -> &str {
    let msg = match line.rfind("]: ") {
        Some(idx) => &line[idx + 3..],
        None => line,
    };
    if let Some(rest) = msg.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let after = rest[end + 1..].trim_start();
            if !after.is_empty() {
                return after.trim();
            }
        }
    }
    msg.trim()
}

/// Counts completed advancements for a single instance's game directory.
/// Vanilla/Forge/Fabric all write one JSON file per player per world at
/// `<world>/advancements/<player-uuid>.json`, where every key besides the
/// `DataVersion` field is an advancement id mapping to an object with a
/// `done` bool. Summed across every save folder and every player file
/// found in each, so a shared instance with multiple worlds/players still
/// gets a meaningful total rather than just the most recently played one.
pub fn count_advancements_in_dir(game_dir: &Path) -> u32 {
    let saves_dir = game_dir.join("saves");
    if !saves_dir.exists() {
        return 0;
    }
    let mut total: u32 = 0;
    let Ok(worlds) = std::fs::read_dir(&saves_dir) else { return 0; };
    for world in worlds.flatten() {
        let adv_dir = world.path().join("advancements");
        if !adv_dir.is_dir() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(&adv_dir) else { continue; };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else { continue; };
            let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else { continue; };
            let Some(obj) = json.as_object() else { continue; };
            for (key, value) in obj {
                if key == "DataVersion" {
                    continue;
                }
                if value.get("done").and_then(|d| d.as_bool()).unwrap_or(false) {
                    total += 1;
                }
            }
        }
    }
    total
}

/// Frontend-facing wrapper for `count_advancements_in_dir` — mirrors
/// `list_mods`'s shape (an explicit `directory` override, since the
/// Global Stats panel calls this once per installed instance rather than
/// against whichever instance happens to be "current").
#[tauri::command]
pub async fn count_advancements(directory: String) -> Result<u32, String> {
    Ok(count_advancements_in_dir(Path::new(&directory)))
}

/// Add this session's elapsed time to an instance's cumulative
/// `total_playtime_seconds` and persist `instances.json`. `started_at` is
/// the `RunningInstanceInfo.started_at` timestamp recorded when the
/// session began (format: `%Y-%m-%d %H:%M:%S`, local time). Called once,
/// right as a session's game process is discovered to have exited —
/// whichever launcher process happens to witness that (a live session's
/// own wait, or a rehydrated pid watcher after a launcher restart).
fn accumulate_playtime(state: &AppState, version_id: &str, started_at: &str) {
    let started = match chrono::NaiveDateTime::parse_from_str(started_at, "%Y-%m-%d %H:%M:%S") {
        Ok(dt) => dt,
        Err(_) => return,
    };
    let elapsed_secs = (chrono::Local::now().naive_local() - started)
        .num_seconds()
        .max(0) as u64;
    let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
    let day_key = started.format("%Y-%m-%d").to_string();
    let mut found = false;

    for inst in instances.iter_mut() {
        if inst.version_id == version_id
            || inst.version_id.trim().eq_ignore_ascii_case(version_id.trim())
            || inst.name.trim().eq_ignore_ascii_case(version_id.trim())
        {
            inst.total_playtime_seconds = inst.total_playtime_seconds.saturating_add(elapsed_secs);
            let entry = inst.playtime_history.entry(day_key.clone()).or_insert(0);
            *entry = entry.saturating_add(elapsed_secs);
            found = true;
            break;
        }
    }

    if !found {
        let game_dir = state.settings.lock().unwrap_or_else(|e| e.into_inner()).resolved_game_directory();
        let new_inst = InstalledInstance {
            id: crate::models::pick_instance_id(&instances, None, &version_id.to_string()),
            name: version_id.to_string(),
            version_id: version_id.to_string(),
            minecraft_version: version_id.to_string(),
            loader: "vanilla".to_string(),
            loader_version: String::new(),
            directory: game_dir.to_string_lossy().to_string(),
            minecraft_directory: game_dir.to_string_lossy().to_string(),
            installed_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            total_playtime_seconds: elapsed_secs,
            playtime_history: {
                let mut h = std::collections::HashMap::new();
                h.insert(day_key, elapsed_secs);
                h
            },
            last_played_at: Some(chrono::Local::now().to_rfc3339()),
            launch_count: 1,
            java_path: None,
            min_ram_mb: None,
            max_ram_mb: None,
            jvm_args: None,
            always_offline: false,
            icon: None,
        };
        instances.push(new_inst);
    }

    drop(instances);
    state.save_instances();
}

/// Apply the Settings → Window Behavior "On Minecraft Close" action, once
/// an instance's game process has actually exited. Called from both the
/// normal in-session exit path (`launch_minecraft`'s background wait) and
/// the rehydrated-pid watcher (`spawn_external_pid_watcher`), since a game
/// closing should behave the same whichever launcher process happened to
/// witness it.
fn apply_on_game_close_action(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let action = state.settings.lock().unwrap_or_else(|e| e.into_inner()).on_game_close.clone();
    match action.as_str() {
        "show" => {
            crate::show_or_recreate_main_window(app);
        }
        "quit" => {
            app.exit(0);
        }
        // "none" (or anything unrecognized): leave the window exactly as
        // it is — don't show it if it was hidden, don't touch it if open.
        _ => {}
    }
}

/// True if a process with the given pid is currently alive. Used at startup
/// to check which pids from a persisted `running_instances.json` (written
/// by a previous, now-exited launcher process) are actually still running
/// the detached game process versus stale leftovers from a game that has
/// since closed.
pub fn is_pid_running(pid: u32) -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        match std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(out) => String::from_utf8_lossy(&out.stdout).contains(&pid.to_string()),
            Err(_) => false,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        // Signal 0 doesn't actually send a signal — it just checks whether
        // we're allowed to signal the pid, which fails distinctly if it
        // doesn't exist.
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .output()
            .map(|out| out.status.success())
            .unwrap_or(false)
    }
}

/// Poll a (not-our-child) pid until it exits, then flip its instance to
/// `running: false` and update the persisted file/frontend accordingly.
/// Used only for instances rehydrated from `running_instances.json` at
/// startup, since those processes weren't spawned by *this* launcher
/// process and so can't be awaited directly with `Child::wait`.
pub fn spawn_external_pid_watcher(app: tauri::AppHandle, version_id: String, pid: u32) {
    // `tokio::spawn` requires already being inside a running Tokio
    // reactor. This is called from Tauri's `setup()` closure, which runs
    // *before* Tauri has entered its async runtime on that thread, so
    // `tokio::spawn` panics there ("there is no reactor running"). Tauri's
    // own `async_runtime::spawn` is safe to call from anywhere — it hands
    // the future to the runtime Tauri manages internally regardless of
    // what context it's called from — so use that instead.
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            if !is_pid_running(pid) {
                break;
            }
        }
        let state = app.state::<AppState>();
        let started_at_for_playtime = {
            let mut running = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
            let info = running.get_mut(&version_id);
            let started_at = info.as_ref().map(|i| i.started_at.clone());
            if let Some(info) = info {
                info.running = false;
            }
            started_at
        };
        if let Some(started_at) = started_at_for_playtime {
            accumulate_playtime(&state, &version_id, &started_at);
        }
        state.save_running_instances();
        let _ = app.emit("instances-changed", ());
        let _ = app.emit("running-instances-changed", ());
        // No crash-report machinery here (this instance's console history
        // isn't available to this launcher process — it was launched by a
        // previous one), so just apply Window Behavior directly.
        apply_on_game_close_action(&app);
    });
}

/// List every instance launched this session — both currently running and
/// ones that have since exited (kept around so their console stays
/// reachable). Sorted with running instances first, most recently started.
#[tauri::command]
pub async fn get_running_instances(
    state: State<'_, AppState>,
) -> Result<Vec<RunningInstanceInfo>, String> {
    let map = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
    let mut list: Vec<RunningInstanceInfo> = map.values().cloned().collect();
    list.sort_by(|a, b| {
        b.running
            .cmp(&a.running)
            .then_with(|| b.started_at.cmp(&a.started_at))
    });
    Ok(list)
}

/// Forcibly terminate a running instance's game process, identified by the
/// PID captured at launch time. If still in pre-launch preparation, gracefully
/// cancels the launch task.
#[tauri::command]
pub async fn kill_instance(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    version_id: String,
) -> Result<(), String> {
    logger::debug(&app, &state, "LAUNCHER", &format!("kill_instance requested for {version_id}"));
    let (pid, was_running) = {
        let map = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
        match map.get(&version_id) {
            Some(info) => (info.pid, info.running),
            None => return Err("Instance is not tracked".to_string()),
        }
    };

    if !was_running {
        return Err("Instance is not currently running".to_string());
    }

    // If there is no process ID yet, the instance is in the pre-launch phase
    // (verifying libraries/assets, downloading Java, resolving metadata).
    // Gracefully cancel the pre-launch startup and mark the instance as stopped.
    let pid = match pid {
        Some(p) => p,
        None => {
            state
                .generic_cancel_flag(&format!("launch-verify-{version_id}"))
                .store(true, std::sync::atomic::Ordering::Relaxed);
            state
                .generic_cancel_flag(&version_id)
                .store(true, std::sync::atomic::Ordering::Relaxed);

            let _ = app.emit("launch-verify-status", &LaunchVerifyStatus {
                version_id: version_id.clone(),
                active: false,
                message: String::new(),
            });

            if let Some(info) = state.running_instances.lock().unwrap_or_else(|e| e.into_inner()).get_mut(&version_id) {
                info.running = false;
            }
            state.save_running_instances();
            let _ = app.emit("running-instances-changed", ());
            logger::info(&app, &state, "LAUNCHER", &format!(
                "Cancelled launch preparation for {}", version_id
            ));
            return Ok(());
        }
    };

    #[cfg(target_os = "windows")]
    let kill_result = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F", "/T"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
    };

    #[cfg(not(target_os = "windows"))]
    let kill_result = std::process::Command::new("kill")
        .args(["-9", &pid.to_string()])
        .output();

    match kill_result {
        Ok(output) if output.status.success() => {
            logger::info(&app, &state, "LAUNCHER", &format!(
                "Killed instance {} (pid {})", version_id, pid
            ));
            if let Some(info) = state.running_instances.lock().unwrap_or_else(|e| e.into_inner()).get_mut(&version_id) {
                info.running = false;
            }
            state.save_running_instances();
            let _ = app.emit("running-instances-changed", ());
            Ok(())
        }
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr).to_string();
            Err(format!("Failed to kill process: {}", stderr.trim()))
        }
        Err(e) => Err(format!("Failed to run kill command: {e}")),
    }
}

/// Full console output captured so far for a given instance (used to
/// populate a newly-opened console window before it starts receiving live
/// `instance-log` events).
#[tauri::command]
pub async fn get_instance_console_logs(
    state: State<'_, AppState>,
    version_id: String,
) -> Result<Vec<LogEntry>, String> {
    {
        let logs = state.instance_logs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(l) = logs.get(&version_id) {
            if !l.is_empty() {
                return Ok(l.clone());
            }
        }
    }
    // Nothing in memory (e.g. the launcher was restarted since the game ran):
    // fall back to the console history saved on disk.
    Ok(state.read_instance_log_file(&version_id))
}

/// Pause the currently running download/install, if any.
#[tauri::command]
pub async fn pause_download(state: State<'_, AppState>, id: Option<String>) -> Result<(), String> {
    for control in state.install_controls_for(id.as_deref()) {
        control.paused.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// Resume a previously paused download/install.
#[tauri::command]
pub async fn resume_download(state: State<'_, AppState>, id: Option<String>) -> Result<(), String> {
    for control in state.install_controls_for(id.as_deref()) {
        control.paused.store(false, Ordering::Relaxed);
    }
    Ok(())
}

/// Cancel the currently running download/install, if any.
#[tauri::command]
pub async fn cancel_download(state: State<'_, AppState>, id: Option<String>) -> Result<(), String> {
    for control in state.install_controls_for(id.as_deref()) {
        control.cancelled.store(true, Ordering::Relaxed);
        // Unblock a paused loop so it can observe the cancellation immediately.
        control.paused.store(false, Ordering::Relaxed);
    }
    Ok(())
}

/// Get list of installed instances, self-healing any instance records whose
/// loader or minecraft_version was previously misidentified or saved as "unknown".
#[tauri::command]
pub async fn get_installed_instances(
    state: State<'_, AppState>,
) -> Result<Vec<InstalledInstance>, String> {
    let mut modified = false;
    let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for inst in &mut instances {
        let is_unknown_loader = inst.loader.trim().is_empty() || inst.loader.eq_ignore_ascii_case("unknown");
        let is_corrupted_mc = !is_likely_mc_version(&inst.minecraft_version);
        if is_unknown_loader || is_corrupted_mc {
            let json_path = PathBuf::from(inst.minecraft_dir())
                .join("versions")
                .join(&inst.version_id)
                .join(format!("{}.json", inst.version_id));
            if let Ok(contents) = std::fs::read_to_string(&json_path) {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&contents) {
                    let (detected_mc, detected_loader) = detect_version_info_from_json(&parsed, &contents, &inst.version_id);
                    if is_unknown_loader && detected_loader != "unknown" {
                        inst.loader = detected_loader;
                        modified = true;
                    }
                    if is_corrupted_mc {
                        if let Some(real_mc) = detected_mc {
                            inst.minecraft_version = real_mc;
                            modified = true;
                        }
                    }
                }
            }
        }
    }
    if modified {
        *state.instances.lock().unwrap_or_else(|e| e.into_inner()) = instances.clone();
        state.save_instances();
    }
    Ok(instances)
}

/// List every instance the user has hidden (see `hide_instance`).
#[tauri::command]
pub async fn get_hidden_instances(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    Ok(state.hidden_instances.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

/// Hide an instance from the main Instances list without deleting anything
/// on disk. Used as the safe alternative when deleting a vanilla instance
/// that other (modded) instances still depend on — the files stay put, so
/// nothing that inherits from them breaks, and the instance can be
/// unhidden again later from Settings → Hidden Instances.
#[tauri::command]
pub async fn hide_instance(state: State<'_, AppState>, version_id: String) -> Result<(), String> {
    {
        let mut hidden = state.hidden_instances.lock().unwrap_or_else(|e| e.into_inner());
        if !hidden.contains(&version_id) {
            hidden.push(version_id);
        }
    }
    state.save_hidden_instances();
    Ok(())
}

/// Unhide a previously-hidden instance so it shows up in the main
/// Instances list again.
#[tauri::command]
pub async fn unhide_instance(state: State<'_, AppState>, version_id: String) -> Result<(), String> {
    {
        let mut hidden = state.hidden_instances.lock().unwrap_or_else(|e| e.into_inner());
        hidden.retain(|v| v != &version_id);
    }
    state.save_hidden_instances();
    Ok(())
}

/// Every other tracked instance that would need `version_id` reinstalled if
/// it were deleted — i.e. any instance on the same Minecraft version whose
/// mod loader's version JSON inherits from the vanilla client
/// (`versions/<minecraft_version>/`). Only meaningful when `version_id`
/// itself is a vanilla install; a modded instance never has dependents.
#[tauri::command]
pub async fn get_dependent_instances(
    state: State<'_, AppState>,
    version_id: String,
) -> Result<Vec<InstalledInstance>, String> {
    let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let Some(target) = instances.iter().find(|i| i.version_id == version_id) else {
        return Ok(Vec::new());
    };
    let is_vanilla = target.loader.trim().is_empty() || target.loader.eq_ignore_ascii_case("vanilla");
    if !is_vanilla {
        return Ok(Vec::new());
    }
    let target_minecraft_version = target.minecraft_version.clone();
    let dependents: Vec<InstalledInstance> = instances
        .into_iter()
        .filter(|i| {
            i.version_id != version_id
                && i.minecraft_version == target_minecraft_version
                && !(i.loader.trim().is_empty() || i.loader.eq_ignore_ascii_case("vanilla"))
        })
        .collect();
    Ok(dependents)
}

/// Remove an installed instance from the tracked list.
#[tauri::command]
pub async fn remove_instance(
    state: State<'_, AppState>,
    version_id: String,
) -> Result<(), String> {
    {
        let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        instances.retain(|i| i.version_id != version_id);
    }
    state.save_instances();
    Ok(())
}

/// Edit an already-tracked instance's display name and/or loader version
/// override. Both fields are optional — `None` leaves the existing value
/// untouched. Used by the "Edit Instance" UI, which only exposes fields
/// that are safe to change without reinstalling (the Minecraft version
/// and mod loader themselves are baked into the installed files).
#[tauri::command]
pub async fn update_instance(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    version_id: String,
    name: Option<String>,
    loader: Option<String>,
    minecraft_version: Option<String>,
    loader_version: Option<String>,
    java_path: Option<String>,
    min_ram_mb: Option<u32>,
    max_ram_mb: Option<u32>,
    jvm_args: Option<String>,
    always_offline: Option<bool>,
) -> Result<InstalledInstance, String> {
    logger::debug(
        &app,
        &state,
        "INSTANCE",
        &format!(
            "update_instance {version_id}: name={name:?} loader={loader:?} mc={minecraft_version:?} loader_version={loader_version:?} min_ram_mb={min_ram_mb:?} max_ram_mb={max_ram_mb:?} java_path_set={} jvm_args_set={}",
            java_path.is_some(),
            jvm_args.is_some()
        ),
    );
    // Renaming a loader instance also renames its on-disk version folder
    // (`versions/<old id>` -> `versions/<new id>`) so the folder keeps
    // matching the instance's display name. Vanilla instances keep their
    // version_id as the Minecraft version — see the comment above
    // `reuse_source_id` in `install_minecraft` for why. Figure out the
    // rename up front, before touching `state.instances`, so we're never
    // left with a folder rename that succeeded but state that didn't (or
    // vice versa).
    let rename_plan: Option<(PathBuf, String, String)> = {
        let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        let inst = instances
            .iter()
            .find(|i| i.version_id == version_id)
            .ok_or_else(|| format!("Instance '{}' not found", version_id))?;
        let is_loader = !(inst.loader.trim().is_empty() || inst.loader.eq_ignore_ascii_case("vanilla"));
        match &name {
            Some(n) if is_loader && !n.trim().is_empty() && n.trim() != inst.name => {
                let versions_dir = PathBuf::from(inst.minecraft_dir()).join("versions");
                let new_id = unique_version_folder_name(
                    &versions_dir,
                    &sanitize_instance_folder_name(n.trim()),
                    Some(inst.version_id.as_str()),
                );
                if new_id != inst.version_id {
                    Some((versions_dir, inst.version_id.clone(), new_id))
                } else {
                    None
                }
            }
            _ => None,
        }
    };

    let new_version_id = if let Some((versions_dir, old_id, new_id)) = rename_plan.clone() {
        let versions_dir_for_rename = versions_dir.clone();
        let old_id_for_rename = old_id.clone();
        let new_id_for_rename = new_id.clone();
        tokio::task::spawn_blocking(move || {
            rename_version_folder(&versions_dir_for_rename, &old_id_for_rename, &new_id_for_rename)
        })
        .await
        .map_err(|e| format!("Rename task failed: {e}"))?
        .map_err(|e| format!("Failed to rename version folder: {e}"))?;

        logger::info(&app, &state, "LAUNCHER", &format!(
            "Renamed instance folder '{}' -> '{}'", old_id, new_id
        ));
        Some(new_id)
    } else {
        None
    };

    let updated = {
        let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        let inst = instances
            .iter_mut()
            .find(|i| i.version_id == version_id)
            .ok_or_else(|| format!("Instance '{}' not found", version_id))?;
        if let Some(n) = name {
            let trimmed = n.trim();
            if !trimmed.is_empty() {
                inst.name = trimmed.to_string();
            }
        }
        if let Some(l) = loader {
            let trimmed = l.trim();
            if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("unknown") {
                inst.loader = trimmed.to_lowercase();
            }
        }
        if let Some(mv) = minecraft_version {
            let trimmed = mv.trim();
            if !trimmed.is_empty() && is_likely_mc_version(trimmed) {
                inst.minecraft_version = trimmed.to_string();
            }
        }
        if let Some(lv) = loader_version {
            inst.loader_version = lv.trim().to_string();
        }
        if let Some(jp) = java_path {
            let trimmed = jp.trim();
            inst.java_path = if trimmed.is_empty() { None } else { Some(trimmed.to_string()) };
        }
        if let Some(min_r) = min_ram_mb {
            inst.min_ram_mb = if min_r == 0 { None } else { Some(min_r) };
        }
        if let Some(max_r) = max_ram_mb {
            inst.max_ram_mb = if max_r == 0 { None } else { Some(max_r) };
        }
        if let Some(ja) = jvm_args {
            let trimmed = ja.trim();
            inst.jvm_args = if trimmed.is_empty() { None } else { Some(trimmed.to_string()) };
        }
        if let Some(ao) = always_offline {
            inst.always_offline = ao;
        }
        if let Some(ref nvid) = new_version_id {
            inst.version_id = nvid.clone();
        }
        inst.clone()
    };
    state.save_instances();

    // Re-key everything else that was tracking the old version_id so it
    // doesn't silently go stale after the rename.
    if let Some((_, old_id, new_id)) = rename_plan {
        // Shortcuts launch an instance by its id, so follow the rename —
        // otherwise they'd point at an instance that "no longer exists".
        crate::commands::shortcuts::rekey_instance_shortcuts(&app, &state, &old_id, &new_id);

        {
            let mut hidden = state.hidden_instances.lock().unwrap_or_else(|e| e.into_inner());
            for h in hidden.iter_mut() {
                if *h == old_id {
                    *h = new_id.clone();
                }
            }
        }
        state.save_hidden_instances();

        {
            let mut logs = state.instance_logs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(l) = logs.remove(&old_id) {
                logs.insert(new_id.clone(), l);
            }
            drop(logs);
            state.rename_instance_log_file(&old_id, &new_id);
        }
        {
            let mut running = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(r) = running.remove(&old_id) {
                running.insert(new_id, r);
            }
        }
    }

    Ok(updated)
}

/// Delete an installed version entirely: removes it from the tracked
/// instance list AND deletes its actual folder on disk
/// (`<game_dir>/versions/<version_id>`), so it also disappears from a
/// subsequent `scan_minecraft_versions` scan.
#[tauri::command]
pub async fn delete_installed_version(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    version_id: String,
    directory: Option<String>,
) -> Result<(), String> {
    // Version files live under the instance's `minecraft_directory` (the
    // shared default Minecraft directory), not necessarily its own
    // `directory` — those are the same for instances installed at the
    // default location, but differ for ones installed to a custom path.
    // Prefer that if we have this instance tracked; otherwise fall back to
    // whatever was passed in or the globally configured game directory.
    //
    // Note this deletes from the *shared* location, so if another instance
    // is using the same version/loader combo, it loses those files too —
    // the same as deleting a version from `.minecraft/versions` would
    // affect every profile that uses it in the vanilla launcher.
    let tracked_dir = {
        let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        instances
            .iter()
            .find(|i| i.version_id == version_id)
            .map(|i| i.minecraft_dir())
    };
    let game_dir = tracked_dir
        .or(directory)
        .map(PathBuf::from)
        .unwrap_or_else(|| state.settings.lock().unwrap_or_else(|e| e.into_inner()).resolved_game_directory());

    let version_folder = game_dir.join("versions").join(&version_id);

    // Basic safety check: never delete outside a "versions" folder, and
    // never delete the versions folder itself (only a specific subfolder).
    if version_folder.file_name().is_none()
        || version_folder.parent().map(|p| p.file_name() != Some(std::ffi::OsStr::new("versions"))).unwrap_or(true)
    {
        return Err("Refusing to delete: unexpected path".to_string());
    }

    if version_folder.is_dir() {
        std::fs::remove_dir_all(&version_folder)
            .map_err(|e| format!("Failed to delete version folder: {e}"))?;
    }

    {
        let mut instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        // The instance's own icon file goes with it.
        for gone in instances.iter().filter(|i| i.version_id == version_id) {
            if let Some(icon) = gone.icon.as_deref() {
                let _ = std::fs::remove_file(icon);
            }
        }
        instances.retain(|i| i.version_id != version_id);
    }
    state.save_instances();
    state.remove_instance_log_file(&version_id);

    {
        let mut hidden = state.hidden_instances.lock().unwrap_or_else(|e| e.into_inner());
        hidden.retain(|h| h != &version_id);
    }
    state.save_hidden_instances();

    logger::info(&app, &state, "LAUNCHER", &format!(
        "Deleted version folder for {version_id}"
    ));

    Ok(())
}

/// Deletes an instance's own data folder — mods, worlds/saves, config,
/// resourcepacks, shaderpacks, screenshots, logs, options.txt, etc. — i.e.
/// everything under `InstalledInstance.directory`. This is opt-in and
/// separate from `delete_installed_version` above, which only removes the
/// shared `versions/<id>` folder.
///
/// `minecraft_directory` is the instance's shared `.minecraft`-style
/// directory (versions/libraries/assets), passed so this can refuse to run
/// when `directory` *is* that shared directory — true for every
/// default-location instance, and for any instance saved before the
/// directory/minecraft_directory split existed. Deleting the shared
/// directory would wipe every other instance's data too, so this is always
/// blocked, both here and by the frontend disabling the toggle for it.
fn robust_remove_dir(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = std::fs::metadata(path) {
            let mut perms = metadata.permissions();
            if perms.mode() & 0o700 != 0o700 {
                perms.set_mode(perms.mode() | 0o700);
                let _ = std::fs::set_permissions(path, perms);
            }
        }
    }
    if let Err(e) = std::fs::remove_dir_all(path) {
        if path.is_dir() {
            if let Ok(entries) = std::fs::read_dir(path) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        let _ = robust_remove_dir(&p);
                    } else {
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            if let Ok(m) = std::fs::metadata(&p) {
                                let mut perms = m.permissions();
                                if perms.mode() & 0o200 == 0 {
                                    perms.set_mode(perms.mode() | 0o600);
                                    let _ = std::fs::set_permissions(&p, perms);
                                }
                            }
                        }
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
            let _ = std::fs::remove_dir(path);
        }
        if path.exists() {
            return Err(format!("Failed to delete folder {}: {e}", path.display()));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn delete_instance_data(
    state: State<'_, AppState>,
    directory: String,
    _minecraft_directory: Option<String>,
) -> Result<(), String> {
    if directory.trim().is_empty() {
        return Err("No instance directory to delete".to_string());
    }

    let target = PathBuf::from(&directory);
    if !target.is_dir() {
        // Nothing to delete — already gone, treat as success.
        return Ok(());
    }
    let canonical_target = std::fs::canonicalize(&target)
        .map_err(|e| format!("Failed to resolve instance directory: {e}"))?;

    // Only refuse when the target IS the .minecraft root itself — wiping that
    // would destroy every other instance's data. Any path whose last component
    // is not ".minecraft" (e.g. !Instances/<name>) is safe to delete.
    // We also guard against the target being exactly the globally configured
    // default game directory, in case someone named a custom folder ".minecraft"
    // at a different location.
    let folder_name = canonical_target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if folder_name.eq_ignore_ascii_case(".minecraft") {
        return Err(
            "Refusing to delete: this directory appears to be the shared .minecraft root".to_string()
        );
    }
    let default_dir = state.settings.lock().unwrap_or_else(|e| e.into_inner()).resolved_game_directory();
    if let Ok(canonical_default) = std::fs::canonicalize(&default_dir) {
        if canonical_target == canonical_default {
            return Err(
                "Refusing to delete: this instance shares its data folder with your main .minecraft directory".to_string()
            );
        }
    }

    robust_remove_dir(&canonical_target)
}


#[cfg(target_os = "linux")]
fn zlib_probe_input(n: usize) -> Vec<u8> {
    const WORDS: [&str; 32] = [
        "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet",
        "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango",
        "uniform", "victor", "whiskey", "xray", "yankee", "zulu", "net", "minecraft", "forge",
        "class", "com", "org",
    ];
    let mut x: u64 = 12345;
    let mut out: Vec<u8> = Vec::with_capacity(n + 16);
    while out.len() < n {
        x = (x * 1103515245 + 12345) & 0x7fffffff;
        out.extend_from_slice(WORDS[((x >> 8) as usize) % WORDS.len()].as_bytes());
        out.push(if (x >> 3) % 7 == 0 { b'/' } else { b' ' });
    }
    out.truncate(n);
    out
}

#[cfg(target_os = "linux")]
fn zlib_probe_crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

/// Second, behavioural zlib test: actually load the zlib the dynamic linker
/// resolves for `libz.so.1` (the same one a system Java would pick up),
/// read its `zlibVersion()` and run real `compress2` calls through it,
/// comparing the compressed bytes with what stock zlib produces. Forge's
/// installer verifies hashes of data compressed via the system zlib, so
/// byte-identical output means it is safe, whatever the build is called.
/// Returns `None` when libz can't be loaded or the sanity compression
/// fails, so callers can fall back to the file-based detection.
#[cfg(target_os = "linux")]
fn probe_system_zlib() -> Option<(String, bool)> {
    use std::ffi::{c_char, c_int, c_ulong, c_void, CStr, CString};

    extern "C" {
        fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> c_int;
    }
    const RTLD_NOW: c_int = 2;

    let candidates = [
        "libz.so.1",
        "/usr/lib/libz.so.1",
        "/usr/lib64/libz.so.1",
        "/lib64/libz.so.1",
        "/usr/lib/x86_64-linux-gnu/libz.so.1",
    ];

    for name in candidates {
        let cname = CString::new(name).ok()?;
        // SAFETY: plain dlopen/dlsym of a well-known library; the function
        // pointers are only called with the documented zlib signatures and
        // the handle is closed before returning.
        unsafe {
            let handle = dlopen(cname.as_ptr(), RTLD_NOW);
            if handle.is_null() {
                continue;
            }
            let ver_sym = dlsym(handle, b"zlibVersion\0".as_ptr() as *const c_char);
            let cmp_sym = dlsym(handle, b"compress2\0".as_ptr() as *const c_char);
            let mut result = None;
            if !ver_sym.is_null() && !cmp_sym.is_null() {
                let zlib_version: extern "C" fn() -> *const c_char = std::mem::transmute(ver_sym);
                let compress2: extern "C" fn(*mut u8, *mut c_ulong, *const u8, c_ulong, c_int) -> c_int =
                    std::mem::transmute(cmp_sym);

                let v = zlib_version();
                if !v.is_null() {
                    let version = CStr::from_ptr(v).to_string_lossy().to_string();
                    // Deterministic, realistic test input (identical generator
                    // was used to record the reference values below with
                    // stock zlib 1.3).
                    let input = zlib_probe_input(65536);
                    // Compressed (len, crc32) recorded from STOCK zlib.
                    // Forge's installer hash checks only break when the
                    // system zlib produces different deflate output than
                    // stock zlib, so compare the actual bytes, not names.
                    let reference: [(c_int, usize, u32); 3] = [
                        (1, 16908, 0x53e3fa9e),
                        (6, 13695, 0x37ff24cb),
                        (9, 13625, 0x727ec6da),
                    ];
                    let mut all_ok = true;
                    let mut all_matched = true;
                    for (level, ref_len, ref_crc) in reference {
                        let mut out = vec![0u8; 80000];
                        let mut out_len: c_ulong = out.len() as c_ulong;
                        let rc = compress2(out.as_mut_ptr(), &mut out_len, input.as_ptr(), input.len() as c_ulong, level);
                        if rc != 0 || out_len == 0 {
                            all_ok = false;
                            break;
                        }
                        let produced = &out[..out_len as usize];
                        if produced.len() != ref_len || zlib_probe_crc32(produced) != ref_crc {
                            all_matched = false;
                        }
                    }
                    if all_ok {
                        result = Some((version, all_matched));
                    }
                }
            }
            dlclose(handle);
            if result.is_some() {
                return result;
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinuxZlibCheckResult {
    pub has_conflict: bool,
    pub distro: String,
}

/// Checks whether the Linux system is running `zlib-ng` / `zlib-ng-compat` instead of standard `zlib`.
/// Used before Forge/NeoForge installations to warn users of hash verification issues.
#[tauri::command]
pub fn check_linux_zlib_conflict() -> LinuxZlibCheckResult {
    #[cfg(target_os = "linux")]
    {
        // 1. Check if pacman reports zlib-ng or zlib-ng-compat installed
        let has_pacman_zlib_ng = std::process::Command::new("pacman")
            .args(["-Q", "zlib-ng-compat"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
            || std::process::Command::new("pacman")
                .args(["-Q", "zlib-ng"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);

        // 2. Check if libz-ng files exist
        let has_libz_ng_file = [
            "/usr/lib/libz-ng.so",
            "/usr/lib64/libz-ng.so",
            "/usr/lib/libz-ng.so.1",
            "/usr/lib64/libz-ng.so.1",
            "/usr/lib/x86_64-linux-gnu/libz-ng.so",
            "/usr/lib/x86_64-linux-gnu/libz-ng.so.1",
        ]
        .iter()
        .any(|p| std::path::Path::new(p).exists());

        // 3. Resolve the libz.so.1 symlink chain and check whether the
        // *real* file it points to is named like zlib-ng-compat's build
        // output, e.g. `libz.so.1.3.1.zlib-ng` — that trailing `.zlib-ng`
        // on the resolved filename is the actual, reliable signal the
        // zlib-ng-compat package uses.
        //
        // This used to scan the raw bytes of the whole file for the
        // substring "zlib-ng" anywhere in it, which false-positived on a
        // plain, ABI-compatible system zlib: several distros now backport
        // zlib-ng's SIMD routines into their regular `zlib` package, and
        // the resulting binary's build/attribution strings can mention
        // "zlib-ng" even though it's not the incompatible drop-in that
        // actually breaks Forge's checksum check. Matching on the resolved
        // filename's suffix instead avoids flagging those newer, unrelated
        // zlib builds.
        let has_zlib_ng_in_libz = [
            "/usr/lib/libz.so.1",
            "/usr/lib64/libz.so.1",
            "/lib64/libz.so.1",
            "/usr/lib/x86_64-linux-gnu/libz.so.1",
        ]
        .iter()
        .any(|p| {
            let path = std::path::Path::new(p);
            if let Ok(target) = std::fs::read_link(path) {
                if target.to_string_lossy().contains("zlib-ng") {
                    return true;
                }
            }
            if let Ok(resolved) = std::fs::canonicalize(path) {
                if let Some(name) = resolved.file_name().and_then(|n| n.to_str()) {
                    if name.ends_with(".zlib-ng") {
                        return true;
                    }
                }
            }
            false
        });

        let distro = std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|content| {
                for line in content.lines() {
                    if let Some(id) = line.strip_prefix("ID=") {
                        return Some(id.trim_matches('"').to_string());
                    }
                }
                None
            })
            .unwrap_or_else(|| "linux".to_string());

        // Only the actual resolved target of libz.so.1 — the file the JVM
        // really loads — determines whether the incompatible zlib-ng
        // drop-in is in effect. Package-manager listings and the mere
        // presence of a libz-ng.so file are not reliable on their own:
        // plenty of systems have zlib-ng-compat installed (or its files
        // sitting on disk) for some other app while libz.so.1 itself still
        // resolves to stock zlib, or have since switched back/updated to a
        // newer, unaffected zlib. Trusting those alone kept telling users
        // with a perfectly fine, newer zlib to "download" a fix they didn't
        // need. Base the verdict solely on has_zlib_ng_in_libz.
        //
        // Second test (authoritative when it works): really load libz and
        // ask it. A custom/patched standard zlib whose file or symlink
        // names happen to look like zlib-ng reports a plain version string
        // and must NOT trigger the warning; a real zlib-ng-compat reports
        // "...zlib-ng". If libz can't be probed, use the file-based result.
        let has_conflict = match probe_system_zlib() {
            Some((version, matches_stock)) => {
                eprintln!("[zlib-check] libz reports version '{version}', output matches stock zlib: {matches_stock}");
                !matches_stock
            }
            None => has_zlib_ng_in_libz,
        };
        let _ = (has_pacman_zlib_ng, has_libz_ng_file); // kept for future diagnostics/logging
        LinuxZlibCheckResult {
            has_conflict,
            distro,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        LinuxZlibCheckResult {
            has_conflict: false,
            distro: String::new(),
        }
    }
}

/// Automatically installs required Linux system packages (e.g. standard `zlib` or `xrandr`)
/// using `pkexec` (PolicyKit) to prompt for system privileges safely.
#[tauri::command]
pub async fn install_linux_package(package_type: String) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let is_arch = std::process::Command::new("which").arg("pacman").output().map(|o| o.status.success()).unwrap_or(false);
        let is_debian = std::process::Command::new("which").arg("apt-get").output().map(|o| o.status.success()).unwrap_or(false);
        let is_fedora = std::process::Command::new("which").arg("dnf").output().map(|o| o.status.success()).unwrap_or(false);
        let is_zypper = std::process::Command::new("which").arg("zypper").output().map(|o| o.status.success()).unwrap_or(false);
        let is_apk = std::process::Command::new("which").arg("apk").output().map(|o| o.status.success()).unwrap_or(false);
        let is_xbps = std::process::Command::new("which").arg("xbps-install").output().map(|o| o.status.success()).unwrap_or(false);

        let has_pkexec = std::process::Command::new("which").arg("pkexec").output().map(|o| o.status.success()).unwrap_or(false);
        if !has_pkexec {
            return Err("pkexec (PolicyKit) was not found on your system. Please install the package manually using your terminal.".to_string());
        }

        let commands_to_try: Vec<(&str, Vec<&str>)> = match package_type.as_str() {
            "zlib" => {
                if is_arch {
                    vec![
                        ("sh", vec!["-c", "printf 'y\\ny\\ny\\ny\\n' | pacman -S zlib lib32-zlib || (pacman -Rdd --noconfirm zlib-ng-compat lib32-zlib-ng-compat 2>/dev/null; pacman -S --noconfirm zlib lib32-zlib || pacman -S --noconfirm zlib)"]),
                    ]
                } else if is_debian {
                    vec![
                        ("apt-get", vec!["install", "-y", "zlib1g", "zlib1g:i386"]),
                        ("apt-get", vec!["install", "-y", "zlib1g"]),
                    ]
                } else if is_fedora {
                    vec![
                        ("dnf", vec!["install", "-y", "zlib", "zlib.i686"]),
                        ("dnf", vec!["install", "-y", "zlib"]),
                    ]
                } else if is_zypper {
                    vec![
                        ("zypper", vec!["install", "-y", "libz1", "libz1-32bit"]),
                        ("zypper", vec!["install", "-y", "libz1"]),
                    ]
                } else if is_apk {
                    vec![("apk", vec!["add", "zlib"])]
                } else if is_xbps {
                    vec![("xbps-install", vec!["-y", "-S", "zlib"])]
                } else {
                    return Err("No supported package manager detected on this Linux system.".to_string());
                }
            }
            "xrandr" => {
                if is_arch {
                    vec![
                        ("pacman", vec!["-S", "--noconfirm", "xorg-xrandr"]),
                        ("sh", vec!["-c", "printf 'y\\ny\\n' | pacman -S xorg-xrandr"]),
                    ]
                } else if is_debian {
                    vec![("apt-get", vec!["install", "-y", "x11-xserver-utils"])]
                } else if is_fedora {
                    vec![("dnf", vec!["install", "-y", "xrandr"])]
                } else if is_zypper {
                    vec![("zypper", vec!["install", "-y", "xrandr"])]
                } else if is_apk {
                    vec![("apk", vec!["add", "xrandr"])]
                } else if is_xbps {
                    vec![("xbps-install", vec!["-y", "-S", "xrandr"])]
                } else {
                    return Err("No supported package manager detected on this Linux system.".to_string());
                }
            }
            _ => return Err("Unknown package type requested.".to_string()),
        };

        let mut last_error = String::new();
        for (bin, args) in commands_to_try {
            let mut full_args = vec![bin];
            full_args.extend(args);

            let res = tokio::task::spawn_blocking(move || {
                std::process::Command::new("pkexec")
                    .args(&full_args)
                    .output()
            })
            .await
            .map_err(|e| format!("Task execution failed: {e}"))?;

            match res {
                Ok(output) if output.status.success() => return Ok(()),
                Ok(output) => {
                    let err = String::from_utf8_lossy(&output.stderr).to_string();
                    let out = String::from_utf8_lossy(&output.stdout).to_string();
                    let combined = format!("{out}\n{err}").trim().to_string();
                    last_error = if combined.is_empty() {
                        "Authentication was cancelled or installation failed.".to_string()
                    } else {
                        combined
                    };
                }
                Err(e) => {
                    last_error = format!("Failed to launch pkexec: {e}");
                }
            }
        }

        Err(format!("Installation failed: {last_error}"))
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err("Package installation is only supported on Linux.".to_string())
    }
}

/// Recursively sum the size in bytes of every file under `path`. Best-effort:
/// unreadable entries (permissions, races with the game writing files) are
/// skipped rather than failing the whole walk.
pub(crate) fn dir_size_bytes(path: &std::path::Path) -> u64 {
    let mut total = 0u64;
    let entries = match std::fs::read_dir(path) {
        Ok(e) => e,
        Err(_) => return 0,
    };
    for entry in entries.flatten() {
        let metadata = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if metadata.is_dir() {
            total = total.saturating_add(dir_size_bytes(&entry.path()));
        } else {
            total = total.saturating_add(metadata.len());
        }
    }
    total
}

/// Total size on disk for one instance, in bytes: its game directory
/// (saves/mods/config/resourcepacks) plus its shared `versions/` +
/// `libraries/` + `assets/` directory, without double-counting when both
/// point at the same folder (the common case for non-"separated" installs).
#[tauri::command]
pub async fn get_instance_disk_size(version_id: String, state: State<'_, AppState>) -> Result<u64, String> {
    let (dir, mc_dir) = {
        let instances = state.instances.lock().unwrap_or_else(|e| e.into_inner());
        let inst = instances
            .iter()
            .find(|i| i.version_id == version_id)
            .ok_or_else(|| "Instance not found".to_string())?;
        (inst.directory.clone(), inst.minecraft_dir())
    };
    tokio::task::spawn_blocking(move || {
        let dir_path = std::path::PathBuf::from(&dir);
        let size = dir_size_bytes(&dir_path);
        if mc_dir != dir {
            let mc_path = std::path::PathBuf::from(&mc_dir);
            size.saturating_add(dir_size_bytes(&mc_path))
        } else {
            size
        }
    })
    .await
    .map_err(|e| format!("Failed to compute instance size: {e}"))
}

/// Turns a bare "No such file or directory (os error 2)" from `spawn()` into
/// something that says *which* path is the problem.
fn describe_spawn_failure(e: &std::io::Error, exe: &std::path::Path, cwd: &std::path::Path) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        if !exe.exists() {
            return format!("Failed to start game: the Java executable doesn't exist ({}). Re-select Java in Settings or delete the managed java folder so it re-downloads.", exe.display());
        }
        if !cwd.is_dir() {
            return format!("Failed to start game: the game folder doesn't exist ({}).", cwd.display());
        }
        return format!(
            "Failed to start game: {} exists but can't be started (its system loader is missing — usually a Java build for the wrong C library or CPU architecture). Delete the managed java folder so the right one is downloaded, or pick a system Java in Settings.",
            exe.display()
        );
    }
    format!("Failed to start game: {e}")
}

/// Returns reduced (max, min) heap sizes in MB when the requested ones would
/// use more than a safe share of physical RAM, otherwise `None`.
///
/// Linux keeps the original 70 % cap. On Windows/macOS the cap is 60 %: the
/// OS, the launcher's WebView2 and the JVM's off-heap memory (ZGC especially)
/// need the rest, and a 4 GB `-Xmx` on a 4 GB PC makes the whole system
/// thrash, which freezes the launcher UI too.
fn clamp_heap_to_system_ram(max_mb: u32, min_mb: u32) -> Option<(u32, u32)> {
    let total_mb = crate::models::system_ram_mb()?;
    let pct: u64 = if cfg!(target_os = "linux") { 70 } else { 60 };
    let cap = (total_mb * pct / 100).max(1024) as u32;
    if max_mb > cap {
        return Some((cap, min_mb.min(cap)));
    }
    None
}
