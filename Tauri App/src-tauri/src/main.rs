#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if !zero_launcher_lib::run_log_window_if_requested() {
        zero_launcher_lib::run()
    }
}
