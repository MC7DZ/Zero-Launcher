mod boot_appearance;
mod ui_scale;
mod commands;
mod config;
mod crashlog;
mod log_window;
mod crashreport;
mod diagnostics;
mod discord_rpc;
mod first_run_setup;
mod logger;
mod models;
mod network;
mod state;
mod watchdog;

use state::AppState;
use discord_rpc::{DiscordRpcManager, DiscordRpcState};
use std::sync::Mutex;
use std::path::PathBuf;
use tauri::Manager;
use tauri::Emitter;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{TrayIconBuilder, TrayIconEvent, MouseButton, MouseButtonState};
use tauri::image::Image;
use tauri::WindowEvent;

/// Wraps the generated command handler so every IPC call is logged
/// (command name + sanitized arguments) before it runs.
fn traced_handler(
    handler: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        diagnostics::trace_invoke(&invoke);
        handler(invoke)
    }
}

/// Last time the tray toggled the main window (ms since the epoch of
/// `TRAY_EPOCH`). A double-click delivers click + double-click events
/// back-to-back on some platforms; without a debounce the window would
/// flicker hide→show (or show→hide→show) instead of toggling once.
static TRAY_EPOCH: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
static TRAY_LAST_TOGGLE_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
const TRAY_DEBOUNCE_MS: u64 = 450;

static TRAY_CLOSING_WINDOW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn should_hide_to_tray(app_handle: &tauri::AppHandle) -> bool {
    let Some(state) = app_handle.try_state::<AppState>() else {
        return false;
    };
    let settings = state.settings.lock().unwrap_or_else(|e| e.into_inner());
    let running = state
        .running_instances
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .any(|info| info.running);
    (running || !commands::updater::update_is_staged())
        && settings.enable_system_tray
        && settings.on_launcher_close == "tray"
        && (running || settings.always_hide_to_tray)
}

fn attach_main_window_handlers(app_handle: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    ui_scale::attach(window);
    // The window is declared in tauri.conf.json rather than
    // built here, and on Linux (GTK) that path doesn't always
    // pick up the bundle's app icon for the *window* itself —
    // only for the packaged binary/.desktop entry.
    if let Ok(window_icon) = Image::from_bytes(include_bytes!("../icons/icon.png")) {
        let _ = window.set_icon(window_icon);
    }
    let app_handle_clone = app_handle.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { .. } = event {
            let state = app_handle_clone.state::<AppState>();
            let (should_hide, notify_tray) = {
                let mut settings = state.settings.lock().unwrap_or_else(|e| e.into_inner());
                let running = state
                    .running_instances
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .values()
                    .any(|info| info.running);
                let should_hide = (running || !commands::updater::update_is_staged())
                    && settings.enable_system_tray
                    && settings.on_launcher_close == "tray"
                    && (running || settings.always_hide_to_tray);
                let notify_tray = should_hide && !settings.tray_notification_shown;
                if notify_tray {
                    settings.tray_notification_shown = true;
                }
                (should_hide, notify_tray)
            };
            logger::debug(
                &app_handle_clone,
                &state,
                "WINDOW",
                &format!("CloseRequested on main window: destroy_to_tray={should_hide}, first_tray_notice={notify_tray}"),
            );
            if should_hide {
                // Allow the WebView window to close/destroy so its RAM/GPU
                // resources are freed; RunEvent::ExitRequested prevents the
                // app process itself from exiting.
                commands::trim_memory();
                if notify_tray {
                    state.save_settings_to_disk();
                    use tauri_plugin_notification::NotificationExt;
                    let _ = app_handle_clone
                        .notification()
                        .builder()
                        .title("Zero Launcher")
                        .body("Zero Launcher is running in the system tray. Click the tray icon to restore.")
                        .show();
                }
            }
        } else if let WindowEvent::Focused(false) = event {
            commands::trim_memory();
        }
    });
}

/// Shows the `"main"` window if it exists, or recreates it from `tauri.conf.json`
/// if it was destroyed when minimized to the tray.
pub fn show_or_recreate_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = app.emit("launcher-shown", ());
    } else if let Some(win_config) = app.config().app.windows.first() {
        if let Some(st) = app.try_state::<AppState>() {
            logger::debug(app, &st, "TRAY", "recreating main window from config");
        }
        match tauri::WebviewWindowBuilder::from_config(app, win_config) {
            Ok(builder) => match builder
                .initialization_script("window.__REOPENED_FROM_TRAY = true;")
                .build()
            {
                Ok(window) => {
                    attach_main_window_handlers(app, &window);
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                Err(e) => {
                    if let Some(st) = app.try_state::<AppState>() {
                        logger::warn(app, &st, "TRAY", &format!("failed to build main window: {e}"));
                    }
                }
            },
            Err(e) => {
                if let Some(st) = app.try_state::<AppState>() {
                    logger::warn(app, &st, "TRAY", &format!("failed to create window builder: {e}"));
                }
            }
        }
    } else if let Some(st) = app.try_state::<AppState>() {
        logger::warn(app, &st, "TRAY", "no window config found to recreate main window");
    }
}

/// Shows/recreates the main window if closed or hidden, closes it to tray if
/// visible. Shared by the tray menu item, single click and double click.
fn toggle_main_window(app: &tauri::AppHandle, source: &str) {
    use std::sync::atomic::Ordering;
    let now = TRAY_EPOCH
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64;
    let last = TRAY_LAST_TOGGLE_MS.load(Ordering::SeqCst);
    if last != 0 && now.saturating_sub(last) < TRAY_DEBOUNCE_MS {
        if let Some(st) = app.try_state::<AppState>() {
            logger::debug(app, &st, "TRAY", &format!(
                "{source}: ignored (debounce, {} ms since last toggle)", now.saturating_sub(last)
            ));
        }
        return;
    }
    TRAY_LAST_TOGGLE_MS.store(now.max(1), Ordering::SeqCst);

    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        if let Some(st) = app.try_state::<AppState>() {
            logger::debug(app, &st, "TRAY", &format!(
                "{source}: toggle requested (visible={visible}, minimized={minimized})"
            ));
        }
        if visible && !minimized {
            TRAY_CLOSING_WINDOW.store(true, Ordering::SeqCst);
            if let Err(e) = window.close() {
                TRAY_CLOSING_WINDOW.store(false, Ordering::SeqCst);
                if let Some(st) = app.try_state::<AppState>() {
                    logger::warn(app, &st, "TRAY", &format!("{source}: close failed: {e}"));
                }
            }
        } else {
            show_or_recreate_main_window(app);
        }
    } else {
        show_or_recreate_main_window(app);
    }
}

pub fn run() {
    // Panic hook first, so even panics during startup leave a report.
    crashlog::install_panic_hook();

    // WebKitGTK's DMA-BUF renderer is unreliable across many GPU/driver
    // combinations (especially binaries built in a generic CI environment,
    // like GitHub Actions runners) and can silently render a blank
    // black/white window instead of the UI. Disabling it forces WebKit to
    // fall back to a compositing path that works everywhere. Must be set
    // before the webview is created, so this has to happen at the very
    // start of run().
    #[cfg(target_os = "linux")]
    {
        // ── Aggressive glibc RAM Optimization & Heap Trimming ──
        // Capping arenas to 2 and setting tight 64KB trim thresholds ensures unused RAM
        // is immediately released back to the Linux kernel.
        std::env::set_var("MALLOC_ARENA_MAX", "2");
        std::env::set_var("MALLOC_TRIM_THRESHOLD_", "65536");
        std::env::set_var("MALLOC_MMAP_THRESHOLD_", "65536");

        // ── WebKitGTK RAM Optimizations ──
        // Sharing a single web process prevents spawning separate ~150-250MB WebProcess instances.
        std::env::set_var("WEBKIT_USE_SINGLE_WEB_PROCESS", "1");
        // Instructs WebKit to proactively respond to memory pressure and release caches.
        std::env::set_var("WEBKIT_MEMORY_PRESSURE_RELIEF", "1");

        // ── Hardware Acceleration (GPU) — Enabled by Default ──
        let mut settings_path = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        settings_path.push("Zero Launcher");
        settings_path.push("settings.json");
        let hw_accel = if settings_path.exists() {
            std::fs::read_to_string(&settings_path)
                .ok()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .and_then(|v| v.get("enable_hardware_acceleration").and_then(|b| b.as_bool()))
                .unwrap_or(true)
        } else {
            true
        };

        // ChromeOS Linux (Crostini) runs in a VM with a virtual GPU, where the
        // GPU path can leave the page blank before any JavaScript runs.
        // Use software rendering there, whatever the saved setting says.
        let is_crostini = std::path::Path::new("/opt/google/cros-containers").exists()
            || std::path::Path::new("/dev/.cros_milestone").exists();

        if hw_accel && !is_crostini {
            // Hardware acceleration enabled:
            // Do NOT set WEBKIT_FORCE_COMPOSITING_MODE=1. Forcing compositing mode
            // bypasses partial-damage checks and forces full buffer swaps on every
            // frame, which causes aggressive flickering on transparent Wayland windows.
            std::env::remove_var("WEBKIT_FORCE_COMPOSITING_MODE");
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "0");
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "0");

            // On Wayland with transparent windows, WebKitGTK's DMA-BUF buffer exchange
            // causes flickering on partial-damage updates (e.g. tabs, drawers, buttons).
            // Forcing SHM transport keeps GPU acceleration (WebGL, compositing, shaders) active
            // inside the web process while preventing buffer swap tearing with the compositor.
            if std::env::var("WAYLAND_DISPLAY").is_ok() {
                std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
            }
        } else {
            // Software rendering: user opted out in Settings, or running on Crostini
            std::env::remove_var("WEBKIT_FORCE_COMPOSITING_MODE");
            std::env::remove_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM");
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }

        // Wayland compositors (and GNOME/KDE's alt-tab/taskbar in
        // particular) don't use window.set_icon() at all — there's no
        // pixmap-passing protocol like X11 has. Instead they identify a
        // window by its xdg-shell "app_id" and look up an installed
        // .desktop file with a matching id/StartupWMClass to find an icon.
        // GTK derives that app_id from GLib's "prgname" the first time a
        // window is realized, and if we never set it ourselves, GLib falls
        // back to guessing it from argv[0] — which, for a binary launched
        // out of an extracted AppImage, is some unpredictable temp mount
        // path rather than "zerolauncher". That mismatch is why alt-tab
        // was showing a generic Wayland icon instead of ours. Setting this
        // explicitly, before any window exists, makes the reported app_id
        // match the "zerolauncher.desktop" entry first_run_setup installs,
        // so the compositor can resolve our actual icon.
        glib::set_prgname(Some("zerolauncher"));
        glib::set_application_name("Zero Launcher");
    }

    if commands::updater::maybe_run_update_helper() {
        return;
    }

    // Windows equivalent of the Wayland app_id problem above: without an
    // explicit AppUserModelID, Windows has no reliable way to know that
    // *this* running process and the Desktop/Start Menu .lnk shortcuts
    // (first_run_setup::create_windows_shortcuts) represent the same
    // application. The practical symptom is a taskbar icon that doesn't
    // match the running app — e.g. right after launching from a pinned
    // shortcut, or when the shortcut is pinned to the taskbar, Windows can
    // keep showing that shortcut's own icon (icons/shortcut.ico — the
    // branded variant meant only for the static Desktop/Start Menu icon)
    // instead of swapping over to the live window's icon (icons/icon.png,
    // set via window.set_icon() below, same as the tray icon).
    //
    // Registering the same identifier used everywhere else (tauri.conf.json
    // "identifier": "com.zerolauncher.app") fixes this at the source: it
    // doesn't change the shortcut files or their icon at all, it just tells
    // Windows "the taskbar entry for this process is the same app as that
    // shortcut", so the taskbar consistently shows the running app's own
    // icon rather than a stale shortcut icon. Must be called before any
    // window is created.
    #[cfg(target_os = "windows")]
    set_windows_app_user_model_id("com.zerolauncher.app");

    tauri::Builder::default()
        // Must be the first plugin registered. If the launcher is opened
        // again while it's already running, this fires in the *existing*
        // process instead of a second instance starting up — we just show
        // and focus the window that's already there.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(st) = app.try_state::<AppState>() {
                logger::debug(app, &st, "APP", &format!("Second instance started with args={:?}", args));
            }
            if let Some(parsed) = crate::commands::shortcuts::parse_cli_launch_args(&args) {
                let parsed = crate::commands::shortcuts::resolve_instance_found(app, parsed);
                let _ = app.emit("cli-launch-instance", parsed);
            } else {
                if let Some(st) = app.try_state::<AppState>() {
                    logger::debug(app, &st, "APP", "Second instance has no launch args — showing existing window");
                }
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                    // See the matching emit() calls in the tray handlers below for
                    // why this exists.
                    let _ = app.emit("launcher-shown", ());
                }
            }
        }))
        .plugin(tauri_plugin_notification::init())
        // Powers every window.__TAURI__.dialog.open()/save() call in the
        // frontend (skin import, mod install, background image, Java path,
        // export/import saves, etc.). Without this registered, `dialog` is
        // simply undefined on the frontend and every one of those pickers
        // silently no-ops or falls back to a broken path-less <input type=file>.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_drag::init())
        // Verbose diagnostics: page loads + every window event (throttled).
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                watchdog::page_load_started();
            }
            diagnostics::trace_page_load(webview, payload)
        })
        .on_window_event(|window, event| diagnostics::trace_window_event(window, event))
        .setup(|app| {
            // Very first thing: resolve the accent colour the startup/setup
            // windows use (saved value, or the default on a fresh install).
            let _ = boot_appearance::get();

            // Next: make sure the launcher is
            // installed in its permanent home with a proper shortcut
            // before anything else (tray, main window, state) is set up.
            first_run_setup::run_first_time_setup(&app.handle().clone());

            #[cfg(target_os = "linux")]
            // Run icon-cache update in the background — `gtk-update-icon-cache`
            // can take 50–200 ms and doesn't need to finish before the window
            // appears. Spawning it off the setup thread keeps startup fast.
            std::thread::spawn(|| {
                let _ = first_run_setup::ensure_linux_xdg_icons();
            });
            #[cfg(target_os = "windows")]
            let _ = first_run_setup::ensure_windows_shortcuts();

            // Linux/macOS: ~/Zero Launcher
            // Windows: %APPDATA%/Zero Launcher
            // Must match `first_run_setup::install_dir()` and
            // `commands::java::java_install_dir()`, which already split on
            // platform this way — otherwise the exe/Java installs end up in
            // %APPDATA% while settings/instances/accounts end up in the
            // Windows user profile root, splitting the launcher's data
            // across two unrelated folders.
            #[cfg(target_os = "windows")]
            let mut data_dir = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
            #[cfg(not(target_os = "windows"))]
            let mut data_dir = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
            data_dir.push("Zero Launcher");
            std::fs::create_dir_all(&data_dir).ok();

            // Initialize app state with persistence in the platform data dir
            // Must run before AppState::new, which archives the previous latest.log.
            commands::updater::cleanup_old_executable(&data_dir);
            commands::updater::apply_leftover_update(app.handle(), &data_dir);
            crashlog::install_files(&data_dir);
            let state = AppState::new(data_dir.clone());
            // Shortcut launch (`--launch-instance`): the main window must NOT
            // be hidden from Rust here. WebKitGTK doesn't run a hidden
            // window's page (no DOMContentLoaded, no IPC), so the frontend
            // never fetched the launch args, the game never started, and
            // showing the window later from the tray gave a frozen page
            // (UI-freeze crash report 58ac9126). The frontend hides the
            // window itself as soon as it has the args and knows the
            // instance exists.
            let has_cli_launch = state.cli_launch_args.lock().unwrap_or_else(|e| e.into_inner()).is_some();

            // Rehydrate instances that were still running when a *previous*
            // launcher process quit. Those game processes are spawned
            // detached (see minecraft::launch_minecraft) specifically so
            // they keep playing through a launcher restart — this is the
            // other half of that: reading back what was persisted to
            // running_instances.json and, for every pid that's actually
            // still alive, restoring it as "running" and starting a
            // watcher so we notice when it eventually does exit.
            let persisted = state::AppState::load_persisted_running_instances(&data_dir);
            {
                let mut running = state.running_instances.lock().unwrap_or_else(|e| e.into_inner());
                for info in persisted {
                    if let Some(pid) = info.pid {
                        if commands::minecraft::is_pid_running(pid) {
                            let version_id = info.version_id.clone();
                            running.insert(version_id.clone(), info);
                            commands::minecraft::spawn_external_pid_watcher(
                                app.handle().clone(),
                                version_id,
                                pid,
                            );
                        }
                    }
                }
            }
            // Drop any entries that turned out to be stale (process no
            // longer alive) from the file itself.
            state.save_running_instances();

            app.manage(state);
            app.manage(DiscordRpcState(Mutex::new(DiscordRpcManager::new())));

            if has_cli_launch {
                let st = app.state::<AppState>();
                logger::info(app.handle(), &st, "SHORTCUT", "Started from a shortcut — waiting for the frontend to pick up the launch request");
                // Safety net: if the page never asks for the launch args
                // (broken frontend, blocked webview, ...) don't leave the
                // user with an invisible launcher — show the window.
                let fallback_handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(15));
                    if let Some(st) = fallback_handle.try_state::<AppState>() {
                        let still_pending = st.cli_launch_args.lock().unwrap_or_else(|e| e.into_inner()).is_some();
                        if still_pending {
                            logger::error(&fallback_handle, &st, "SHORTCUT", "Frontend never picked up the shortcut launch request after 15 s — showing the launcher window");
                            if let Some(w) = fallback_handle.get_webview_window("main") {
                                let _ = w.show();
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            }
                        }
                    }
                });
            }

            // ── Diagnostics ──
            // State is managed now, so logging works from here on.
            {
                let handle = app.handle().clone();
                diagnostics::log_startup_environment(&handle);
                diagnostics::start_sampler(handle.clone());
                // Freeze watchdog + crash-report uploader.
                watchdog::start(handle.clone());
                crashreport::start(handle);
            }

            // ── System tray ──
            let show_hide_item = MenuItemBuilder::with_id("show_hide", "Show / Hide")
                .build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "Quit ZeroLauncher")
                .build(app)?;
            let tray_menu = MenuBuilder::new(app)
                .item(&show_hide_item)
                .separator()
                .item(&quit_item)
                .build()?;

            let tray_icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;

            TrayIconBuilder::with_id("main-tray")
                .icon(tray_icon)
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .tooltip("ZeroLauncher")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show_hide" => {
                        toggle_main_window(app, "Tray menu: Show / Hide");
                    }
                    "quit" => {
                        if let Some(st) = app.try_state::<AppState>() {
                            logger::info(app, &st, "TRAY", "Tray menu: Quit clicked — shutting down launcher");
                        }
                        if let Some(rpc_state) = app.try_state::<DiscordRpcState>() {
                            rpc_state.0.lock().unwrap_or_else(|e| e.into_inner()).shutdown();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    let app = tray.app_handle();
                    match event {
                        // Single left click (release) toggles…
                        TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                            toggle_main_window(app, "Tray left click");
                        }
                        // …and so does a double click. Both go through the same
                        // debounce, so click + double-click toggles only once.
                        TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => {
                            toggle_main_window(app, "Tray double click");
                        }
                        _ => {}
                    }
                })
                .build(app)?;

            // What happens when the main window is closed is governed by
            // Settings → Window Behavior ("On Launcher Close") — see the
            // CloseRequested handler below.
            let app_handle = app.handle();
            if let Some(window) = app_handle.get_webview_window("main") {
                attach_main_window_handlers(app_handle, &window);
            }

            Ok(())
        })
        .invoke_handler(traced_handler(tauri::generate_handler![
            boot_appearance::get_boot_appearance,
            diagnostics::frontend_log_batch,
            watchdog::watchdog_heartbeat,
            crashreport::send_test_crash_report,
            commands::cancel_generic_download,
            commands::open_launcher_folder,
            commands::open_instance_folder,
            commands::get_storage_usage,
            commands::open_storage_folder,
            commands::clear_storage_item,
            commands::open_url_in_browser,
            commands::get_launcher_version,
            commands::get_system_info,
            commands::load_global_stats,
            commands::save_global_stats,
            commands::updater::check_for_update,
            commands::updater::get_all_changelogs,
            commands::updater::download_update,
            commands::updater::install_update,
            commands::updater::staged_update,
            commands::updater::apply_staged_update,
            commands::updater::restart_into_update,
            commands::discover::set_api_failure_test,
            commands::discover::get_api_failure_test,
            commands::updater::open_current_exe_folder,
            // Minecraft
            commands::minecraft::get_available_versions,
            commands::minecraft::get_loader_versions,
            commands::minecraft::get_cached_versions,
            commands::minecraft::scan_minecraft_versions,
            commands::minecraft::install_minecraft,
            commands::minecraft::launch_minecraft,
            commands::minecraft::get_installed_instances,
            commands::minecraft::remove_instance,
            commands::minecraft::update_instance,
            commands::minecraft::delete_installed_version,
            commands::minecraft::delete_instance_data,
            commands::minecraft::get_hidden_instances,
            commands::minecraft::hide_instance,
            commands::minecraft::unhide_instance,
            commands::minecraft::get_dependent_instances,
            commands::minecraft::pause_download,
            commands::minecraft::resume_download,
            commands::minecraft::cancel_download,
            commands::minecraft::get_running_instances,
            commands::minecraft::count_advancements,
            commands::minecraft::kill_instance,
            commands::crash_analysis::take_pending_crash_report,
            commands::logs::open_log_window,
            commands::minecraft::check_linux_zlib_conflict,
            commands::minecraft::install_linux_package,
            commands::minecraft::get_instance_disk_size,
            commands::shortcuts::create_instance_shortcut,
            commands::shortcuts::save_custom_instance_icon,
            commands::shortcuts::set_instance_icon,
            commands::shortcuts::fetch_remote_icon,
            commands::shortcuts::list_icon_library,
            commands::shortcuts::add_icon_to_library,
            commands::shortcuts::remove_icon_from_library,
            commands::shortcuts::get_cli_launch_args,
            commands::shortcuts::hide_main_window,
            commands::shortcuts::show_main_window,
            commands::shortcuts::delete_instance_shortcuts,
            commands::shortcuts::list_shortcuts,
            commands::shortcuts::update_shortcut,
            commands::shortcuts::delete_shortcut,
            // Modpack import (.mrpack / CurseForge zip drag-and-drop)
            commands::modpack::preview_modpack,
            commands::modpack::import_modpack,
            commands::modpack::get_modpack_info,
            // Java
            commands::java::list_java_installations,
            commands::java::install_managed_java,
            commands::java::delete_managed_java,
            commands::java::get_managed_java_root_path,
            commands::java::open_managed_java_dir,
            commands::java::add_custom_java_path,
            commands::java::remove_custom_java_path,
            // Accounts
            commands::accounts::add_offline_account,
            commands::accounts::remove_account,
            commands::accounts::list_accounts,
            commands::accounts::set_active_account,
            commands::msa::microsoft_device_code_start,
            commands::msa::microsoft_device_code_poll,
            commands::msa::microsoft_device_code_cancel,
            commands::msa::refresh_microsoft_account,
            commands::msa::refresh_all_microsoft_accounts,
            commands::elyby::elyby_login,
            commands::elyby::elyby_logout,
            commands::elyby::elyby_oauth_start,
            commands::elyby::elyby_oauth_poll,
            commands::elyby::elyby_oauth_cancel,
            commands::elyby::get_elyby_skin_info,
            // Skin management
            commands::skins::list_skins,
            commands::skins::import_skin,
            commands::skins::delete_skin,
            commands::skins::cache_skin_texture,
            commands::skins::cache_account_skin,
            commands::skins::fetch_elyby_skin,
            commands::skins::list_cached_skins,
            commands::skins::upload_skin_to_mojang,
            commands::skins::reset_mojang_skin,
            commands::skins::get_account_capes,
            commands::skins::equip_mojang_cape,
            // Mods
            commands::mods::list_mods,
            commands::mods::toggle_mod,
            commands::mods::delete_mod,
            commands::mods::open_mods_folder,
            commands::mods::install_mod_files,
            commands::mods::list_packs,
            commands::mods::open_packs_folder,
            commands::mods::install_pack_files,
            commands::mods::list_screenshots,
            commands::mods::open_screenshots_folder,
            commands::mods::read_screenshot_image,
            commands::mods::list_worlds,
            commands::mods::open_worlds_folder,
            commands::mods::install_world_files,
            commands::mods::read_world_icon,
            commands::mods::delete_world,
            commands::mods::list_servers,
            commands::mods::add_server,
            commands::mods::delete_server,
            commands::mods::ping_server,
            commands::mods::export_mods_list,
            commands::mods::read_mods_list_file,
            // Presets
            commands::presets::list_presets,
            commands::presets::get_local_presets,
            commands::presets::sync_presets,
            commands::presets::get_preset_icon_path,
            commands::presets::resolve_preset_mod_url,
            commands::presets::get_preset_installed_mods,
            commands::presets::apply_preset_config,
            // Discover
            commands::discover::discover_search,
            commands::discover::discover_api_status,
            commands::discover::discover_get_versions,
            commands::discover::discover_get_project,
            commands::discover::discover_get_project_details,
            commands::discover::discover_download,
            commands::discover::discover_download_to_temp,
            commands::discover::discover_get_game_versions,
            commands::discover::discover_get_categories,
            commands::discover::discover_get_resolutions,
            commands::discover::discover_get_performance_impacts,
            commands::discover::discover_get_features,
            commands::discover::discover_get_licenses,
            commands::discover::cache_mod_icon,
            commands::discover::identify_mods_by_hash,
            commands::discover::discover_get_projects_batch,
            // Settings
            commands::settings::get_settings,
            commands::settings::get_recommended_ram,
            commands::settings::save_settings,
            commands::settings::reset_settings,
            commands::settings::read_background_image,
            commands::settings::update_discord_presence,
            commands::settings::get_default_minecraft_dir,
            commands::settings::report_activity,
            commands::mods::delete_instance_subpath,
            // Sound & Effects
            commands::play_click_sound,
            commands::play_soft_sound,
            // Logs
            commands::logs::get_logs,
            commands::logs::clear_logs,
            commands::logs::export_logs,
            commands::logs::get_logs_folder_path,
            commands::logs::open_logs_folder,
            commands::logs::get_latest_log_contents,
            commands::logs::resolve_background_path,
            commands::logs::ensure_creator_background,
            commands::open_devtools,
            commands::reload_launcher,
            commands::window_minimize,
            commands::window_toggle_maximize,
            commands::window_close,
            commands::window_is_maximized,
            commands::window_center,
            commands::window_toggle_fullscreen,
            commands::window_toggle_always_on_top,
            commands::trim_memory,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            diagnostics::trace_run_event(app_handle, &event);
            if matches!(event, tauri::RunEvent::Exit) {
                commands::updater::apply_pending_update(app_handle);
            }
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
                // code is None when triggered by the last window closing,
                // and Some(...) when triggered by an explicit app.exit(0)
                // (e.g. from the tray "Quit" menu item).
                let from_tray = TRAY_CLOSING_WINDOW.swap(false, std::sync::atomic::Ordering::SeqCst);
                if code.is_none() && (from_tray || should_hide_to_tray(app_handle)) {
                    api.prevent_exit();
                }
            }
            // Fires on every way the app can shut down (last window closed,
            // app.exit(0) from the tray "Quit" item, OS session end, etc).
            // Without this the Discord IPC pipe was only ever torn down by
            // the OS killing the process — Discord wouldn't reliably notice
            // in time and kept showing "Playing ZeroLauncher" after the
            // launcher had already closed.
            if let tauri::RunEvent::Exit = event {
                if let Some(rpc_state) = app_handle.try_state::<DiscordRpcState>() {
                    rpc_state.0.lock().unwrap_or_else(|e| e.into_inner()).shutdown();
                }

                // Privacy → "Clear Account Session on Exit": deactivate
                // (but don't delete) every account so nothing is left
                // signed in for the next person to open the launcher and
                // land on. On next launch the account list is intact, just
                // with no active selection, so the app prompts to pick one.
                if let Some(state) = app_handle.try_state::<AppState>() {
                    let clear_on_exit = state.settings.lock()
                        .map(|s| s.clear_session_on_exit)
                        .unwrap_or(false);
                    if clear_on_exit {
                        let mut accounts = state.accounts.lock().unwrap_or_else(|e| e.into_inner());
                        for acc in accounts.iter_mut() {
                            acc.is_active = false;
                        }
                        drop(accounts);
                        state.save_accounts();
                    }
                }
            }
        });
}

/// Registers this process's AppUserModelID with Windows via
/// `SetCurrentProcessExplicitAppUserModelID` (shell32.dll), so the taskbar
/// ties the running window to the same identity as the Desktop/Start Menu
/// shortcuts. Declared by hand via `extern "system"` rather than pulling in
/// a `windows`/`winapi` crate dependency just for one call — shell32 is
/// already part of every Windows install, so this links against it
/// directly. Best-effort: if it somehow fails, the app still runs fine,
/// just without this taskbar-icon-consistency fix.
#[cfg(target_os = "windows")]
fn set_windows_app_user_model_id(id: &str) {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn SetCurrentProcessExplicitAppUserModelID(AppID: *const u16) -> i32;
    }

    let wide: Vec<u16> = std::ffi::OsStr::new(id)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}
/// Handles `--log-window <file> <title> <accent> [icon] [logs_dir]`. Returns true if this
/// process was a log window, so `main` must not start the launcher.
pub fn run_log_window_if_requested() -> bool {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if !(5..=7).contains(&args.len()) || args[1] != log_window::FLAG {
        return false;
    }
    let title = args[3].to_string_lossy();
    let accent = args[4].to_string_lossy();
    let icon = args.get(5).map(|s| s.to_string_lossy()).unwrap_or_default();
    let logs_dir = args.get(6).map(|s| s.to_string_lossy()).unwrap_or_default();
    if let Err(e) = log_window::run(args[2].clone().into(), &title, &accent, &icon, &logs_dir) {
        eprintln!("log window failed: {e}");
    }
    true
}
