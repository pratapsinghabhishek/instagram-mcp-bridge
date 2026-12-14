// Prevents an additional console window on Windows in release builds.
// Do not remove.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    instagram_bridge_desktop_lib::run()
}
