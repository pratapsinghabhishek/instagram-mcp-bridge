//! Instagram Bridge — Tauri v2 desktop shell.
//!
//! The shell is deliberately thin. All product logic lives in the Node SEA
//! sidecar (`instagram-bridge-core`, the existing bridge binary), which this
//! process spawns with `--gui --no-open --desktop --print-url`. The sidecar
//! prints exactly one JSON line to stdout — `{"url": "...", "port": N}` with
//! the GUI session token inside the URL (`?t=...`) — and then stays running
//! (no idle exit in desktop mode).
//! The shell loads that loopback URL in a native webview window, so the user
//! sees a normal white desktop app: no terminal, no browser tab.
//!
//! Lifecycle rules:
//! - Closing the window hides it to the tray; the bridge keeps running.
//! - Tray "Quit" (or Cmd+Q on macOS) kills the sidecar and exits.
//! - A second launch focuses the existing window (single-instance plugin).
//! - External (non-loopback) links open in the system browser, never in-app.
//! - "Start at Login" toggles the autostart plugin; when launched that way
//!   (the plugin passes `--autostart`) the window starts hidden in the tray.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::Color;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const MAIN_WINDOW: &str = "main";
const SIDECAR_NAME: &str = "instagram-bridge-core";

/// Connection details for the running sidecar, learned from its stdout line.
/// The token is a per-launch GUI session token; it is never logged.
#[derive(Clone)]
struct SidecarInfo {
    port: u16,
    token: String,
}

#[derive(Default)]
struct SidecarState {
    child: Mutex<Option<CommandChild>>,
    info: Mutex<Option<SidecarInfo>>,
    /// True once the user asked to quit, so exit/termination handlers do not
    /// resurrect the window or block the exit.
    quitting: AtomicBool,
}

/// Tray check item kept so its tick can be refreshed after toggling.
#[derive(Default)]
struct TrayState {
    autostart_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn kill_sidecar(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    // Bind each lock result to a named variable in its own scope: a lock
    // temporary in an `if let` scrutinee lives until the end of the
    // enclosing block (E0597 / guard held too long), so never lock inline.
    {
        let child_lock = state.child.lock();
        if let Ok(mut child) = child_lock {
            if let Some(child) = child.take() {
                let _ = child.kill();
            }
        }
    }
    {
        let info_lock = state.info.lock();
        if let Ok(mut info) = info_lock {
            *info = None;
        }
    }
}

fn quit_app(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    state.quitting.store(true, Ordering::SeqCst);
    kill_sidecar(app);
    app.exit(0);
}

/// One raw loopback HTTP request to the sidecar; returns the body on 200.
/// Implemented with a TcpStream so the shell needs no HTTP client crate.
fn sidecar_http(info: &SidecarInfo, method: &str, path: &str, body: Option<&str>) -> Option<String> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let body = body.unwrap_or("");
    let request = format!(
        "{method} {path} HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         x-gui-token: {token}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {len}\r\n\
         Connection: close\r\n\r\n{body}",
        port = info.port,
        token = info.token,
        len = body.len(),
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = String::new();
    stream.read_to_string(&mut response).ok()?;
    if !(response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200")) {
        return None;
    }
    response.split("\r\n\r\n").nth(1).map(str::to_string)
}

/// Flip the bridge master power switch via the sidecar:
/// `GET /api/power` -> `{"enabled": bool, ...}`, then
/// `POST /api/power {"enabled": !current}` (the core's real contract; the
/// flag lives in config.json and every bridge process fresh-reads it).
/// Returns false on any failure — the caller then opens the window so the
/// user can use the dashboard's own power control, the source of truth.
fn toggle_power(app: &AppHandle) -> bool {
    let info = {
        let state = app.state::<SidecarState>();
        let info_lock = state.info.lock();
        match info_lock {
            Ok(guard) => guard.clone(),
            Err(_) => None,
        }
    };
    let Some(info) = info else { return false };
    let Some(body) = sidecar_http(&info, "GET", "/api/power", None) else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&body) else {
        return false;
    };
    let Some(enabled) = value.get("enabled").and_then(|v| v.as_bool()) else {
        return false;
    };
    let payload = format!("{{\"enabled\":{}}}", !enabled);
    sidecar_http(&info, "POST", "/api/power", Some(&payload)).is_some()
}

fn refresh_autostart_check(app: &AppHandle) {
    let enabled = app.autolaunch().is_enabled().unwrap_or(false);
    let state = app.state::<TrayState>();
    let item_lock = state.autostart_item.lock();
    if let Ok(guard) = item_lock {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_checked(enabled);
        }
    }
}

fn apply_autostart(app: &AppHandle, enabled: bool) -> Result<bool, String> {
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|e| e.to_string())?;
    } else {
        manager.disable().map_err(|e| e.to_string())?;
    }
    refresh_autostart_check(app);
    Ok(manager.is_enabled().unwrap_or(enabled))
}

/// Dashboard-facing commands. The dashboard page is served by our own
/// loopback sidecar and gated by its session token; the capability file
/// scopes IPC to this window and `http://127.0.0.1:*` origins only.
/// From the page: `window.__TAURI__.core.invoke("set_autostart", { enabled })`.
#[tauri::command]
fn get_autostart(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    apply_autostart(&app, enabled)
}

#[tauri::command]
fn hide_to_tray(window: WebviewWindow) {
    let _ = window.hide();
}

#[tauri::command]
fn quit_command(app: AppHandle) {
    quit_app(&app);
}

/// In-app clean uninstall (the macOS path, where DMG apps have no
/// uninstaller; also usable on Windows before removing via Settings > Apps).
///
/// Order matters:
/// 1. Disable the shell's own Start-at-Login entry (the autostart plugin
///    names it after the product name; the core cleanup removes the core's
///    own wake/relay/shell entries).
/// 2. Kill the running sidecar so it cannot rewrite settings mid-cleanup.
/// 3. Run a fresh sidecar with `--uninstall-cleanup [--keep-settings]`:
///    removes the `instagram-bridge` entry from AI client configs, removes
///    wake/relay/shell auto-start, disables the web relay server-side
///    (best effort), and — unless keep-settings was explicitly ticked —
///    deletes the settings folder and credential-store entries.
/// Returns the cleanup JSON for the page to display. The app folder itself
/// is removed afterwards by the user (macOS: drag to Trash; Windows:
/// Settings > Apps), which the uninstall page explains.
#[tauri::command]
async fn run_uninstall_cleanup(app: AppHandle, keep_settings: bool) -> Result<String, String> {
    let _ = app.autolaunch().disable();
    refresh_autostart_check(&app);
    kill_sidecar(&app);

    let mut args = vec!["--uninstall-cleanup"];
    if keep_settings {
        args.push("--keep-settings");
    }
    let output = app
        .shell()
        .sidecar(SIDECAR_NAME)
        .map_err(|e| e.to_string())?
        .args(args)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.success() {
        Ok(stdout)
    } else if stdout.is_empty() {
        Err(format!(
            "Cleanup finished with problems (exit {:?}). See the app logs.",
            output.status.code()
        ))
    } else {
        // Exit 2 = partial/refused; the JSON explains what happened.
        Ok(stdout)
    }
}

/// Open the shell's own uninstall page (bundled in desktop/src/).
fn open_uninstall_page(app: &AppHandle) {
    show_main(app);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        // Tauri serves bundled assets from tauri://localhost (http://
        // tauri.localhost on Windows).
        let url = if cfg!(windows) {
            "http://tauri.localhost/uninstall.html"
        } else {
            "tauri://localhost/uninstall.html"
        };
        if let Ok(parsed) = url.parse::<tauri::Url>() {
            let _ = window.navigate(parsed);
        }
    }
}

/// Spawn the sidecar and wire its stdout to the window.
///
/// Dev escape hatch: if `INSTAGRAM_BRIDGE_CORE_URL` is set, no sidecar is
/// spawned and the window loads that URL instead (run the core yourself with
/// `node dist/index.js --gui --no-open` and paste its printed URL). This is
/// a local-developer convenience only; release builds are normally launched
/// without the variable.
fn spawn_sidecar(app: &AppHandle) {
    if let Ok(url) = std::env::var("INSTAGRAM_BRIDGE_CORE_URL") {
        if !url.trim().is_empty() {
            navigate_main(app, url.trim());
            return;
        }
    }

    let sidecar = match app.shell().sidecar(SIDECAR_NAME) {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("[shell] sidecar not found ({err}); run desktop/scripts/build-sidecar.mjs first");
            return;
        }
    };
    let spawned = sidecar
        .args(["--gui", "--no-open", "--desktop", "--print-url"])
        .spawn();
    let (mut rx, child) = match spawned {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("[shell] failed to spawn sidecar: {err}");
            return;
        }
    };
    {
        let state = app.state::<SidecarState>();
        let child_lock = state.child.lock();
        if let Ok(mut guard) = child_lock {
            *guard = Some(child);
        }
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut navigated = false;
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    let line = String::from_utf8_lossy(&bytes);
                    let line = line.trim();
                    // The one JSON handshake line: {"url":...,"port":...}
                    // with the session token inside the URL as ?t=<token>.
                    if line.starts_with('{') {
                        if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
                            let url = value.get("url").and_then(|v| v.as_str());
                            let port = value.get("port").and_then(|v| v.as_u64());
                            let token = url.and_then(|u| {
                                u.parse::<tauri::Url>().ok().and_then(|parsed| {
                                    parsed
                                        .query_pairs()
                                        .find(|(k, _)| k == "t")
                                        .map(|(_, v)| v.into_owned())
                                })
                            });
                            if let (Some(url), Some(port), Some(token)) = (url, port, token) {
                                {
                                    let state = handle.state::<SidecarState>();
                                    let info_lock = state.info.lock();
                                    if let Ok(mut guard) = info_lock {
                                        *guard = Some(SidecarInfo {
                                            port: port as u16,
                                            token,
                                        });
                                    }
                                }
                                if !navigated {
                                    navigated = true;
                                    navigate_main(&handle, url);
                                }
                                continue;
                            }
                        }
                    }
                    // Any other stdout is core logging; never echo a URL that
                    // carries the session token.
                    if !line.is_empty() && !line.contains("?t=") {
                        eprintln!("[core] {line}");
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    let line = String::from_utf8_lossy(&bytes);
                    let line = line.trim();
                    if !line.is_empty() && !line.contains("?t=") {
                        eprintln!("[core] {line}");
                    }
                }
                CommandEvent::Error(err) => {
                    eprintln!("[shell] sidecar error: {err}");
                }
                CommandEvent::Terminated(payload) => {
                    let quitting = {
                        let state = handle.state::<SidecarState>();
                        state.quitting.load(Ordering::SeqCst)
                    };
                    eprintln!("[shell] sidecar exited (code {:?})", payload.code);
                    {
                        let state = handle.state::<SidecarState>();
                        let child_lock = state.child.lock();
                        if let Ok(mut guard) = child_lock {
                            *guard = None;
                        }
                    }
                    {
                        let state = handle.state::<SidecarState>();
                        let info_lock = state.info.lock();
                        if let Ok(mut guard) = info_lock {
                            *guard = None;
                        }
                    }
                    if !quitting {
                        // Unexpected exit: surface the window (it still shows
                        // the last dashboard/splash) instead of dying silently
                        // in the tray. No auto-restart loop by design; Quit +
                        // relaunch is the recovery path.
                        show_main(&handle);
                    }
                    break;
                }
                _ => {}
            }
        }
    });
}

fn navigate_main(app: &AppHandle, url: &str) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        match url.parse::<tauri::Url>() {
            Ok(parsed) => {
                let _ = window.navigate(parsed);
            }
            Err(err) => eprintln!("[shell] sidecar sent an unparseable URL: {err}"),
        }
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Instagram Bridge", true, None::<&str>)?;
    let power = MenuItem::with_id(app, "power", "Turn On / Off", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start at Login",
        true,
        autostart_on,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let uninstall = MenuItem::with_id(
        app,
        "uninstall",
        "Uninstall Instagram Bridge…",
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    {
        let state = app.state::<TrayState>();
        let item_lock = state.autostart_item.lock();
        if let Ok(mut guard) = item_lock {
            *guard = Some(autostart.clone());
        }
    }

    let items: Vec<&dyn IsMenuItem<tauri::Wry>> =
        vec![&open, &power, &sep1, &autostart, &sep2, &uninstall, &quit];
    let menu = Menu::with_items(app, &items)?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("Instagram Bridge")
        .menu(&menu)
        // Left-click opens the window; the menu is on right-click
        // (on macOS the menu still opens from the menu-bar icon).
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "power" => {
                // HTTP on a worker thread so the tray never blocks the UI.
                // If the core has no /api/power yet (or it errors), fall
                // back to opening the dashboard, whose power control is
                // authoritative.
                let handle = app.clone();
                std::thread::spawn(move || {
                    if !toggle_power(&handle) {
                        show_main(&handle);
                    }
                });
            }
            "autostart" => {
                let enabled = app.autolaunch().is_enabled().unwrap_or(false);
                if let Err(err) = apply_autostart(app, !enabled) {
                    eprintln!("[shell] could not change Start at Login: {err}");
                    refresh_autostart_check(app);
                }
            }
            "uninstall" => open_uninstall_page(app),
            "quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// True when `url` belongs in the user's system browser rather than in
/// the app window: external http(s) hosts, mailto/tel. Loopback and the
/// splash page stay in-app; anything else is refused outright.
fn opens_in_system_browser(url: &tauri::Url) -> bool {
    match url.scheme() {
        "http" | "https" => {
            let host = url.host_str().unwrap_or("");
            !(host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "tauri.localhost")
        }
        "mailto" | "tel" => true,
        _ => false,
    }
}

fn build_main_window(app: &AppHandle, start_hidden: bool) -> tauri::Result<WebviewWindow> {
    let handle = app.clone();
    let new_window_handle = app.clone();
    WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title("Instagram Bridge")
        .inner_size(980.0, 760.0)
        .min_inner_size(720.0, 560.0)
        .center()
        .visible(!start_hidden)
        // White app: no dark flash before the dashboard paints.
        .background_color(Color(255, 255, 255, 255))
        .on_navigation(move |url| {
            match url.scheme() {
                // Splash page + webview internals.
                "tauri" | "about" | "data" | "blob" => true,
                "http" | "https" | "mailto" | "tel" => {
                    if opens_in_system_browser(url) {
                        // External links (Meta pages, help, OAuth help, ...)
                        // belong in the user's real browser.
                        let _ = handle.opener().open_url(url.as_str(), None::<&str>);
                        false
                    } else {
                        true
                    }
                }
                _ => false,
            }
        })
        // target="_blank" links and window.open() do NOT go through
        // on_navigation — without this handler WebView2/WKWebView silently
        // drop them (the "Open the Facebook approval page" link did
        // nothing when clicked). Route external URLs to the system
        // browser and deny the in-app window; loopback/about:blank new
        // windows are denied too (the dashboard's window.open('','_blank')
        // pre-open then returns null and it falls back to showing the
        // approval link, which now works via this handler).
        .on_new_window(move |url, _features| {
            if opens_in_system_browser(&url) {
                let _ = new_window_handle
                    .opener()
                    .open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
}

pub fn run() {
    // Passed by the autostart plugin when launching at login: start in the
    // tray without popping a window in the user's face.
    let start_hidden = std::env::args().any(|arg| arg == "--autostart");

    let app = tauri::Builder::default()
        // Single-instance must be the first plugin registered.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .manage(SidecarState::default())
        .manage(TrayState::default())
        .invoke_handler(tauri::generate_handler![
            get_autostart,
            set_autostart,
            hide_to_tray,
            quit_command,
            run_uninstall_cleanup
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW {
                    // Always-on behaviour: close hides to tray, the bridge
                    // keeps running. Only tray Quit / Cmd+Q really exits.
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            build_main_window(&handle, start_hidden)?;
            build_tray(&handle)?;
            spawn_sidecar(&handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Instagram Bridge");

    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            // No window open != quit: this is a tray app. Only an explicit
            // exit (tray Quit / Cmd+Q, which carry a code or set the flag)
            // is allowed through.
            let quitting = {
                let state = app.state::<SidecarState>();
                state.quitting.load(Ordering::SeqCst)
            };
            if code.is_none() && !quitting {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            kill_sidecar(app);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            // Dock icon clicked while hidden in the tray/menu bar.
            show_main(app);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::opens_in_system_browser;

    fn check(url: &str) -> bool {
        opens_in_system_browser(&url.parse::<tauri::Url>().unwrap())
    }

    #[test]
    fn external_links_open_in_system_browser() {
        // The Facebook approval link and other dashboard help links.
        assert!(check("https://www.facebook.com/dialog/oauth?client_id=1"));
        assert!(check("https://ig-bridge-backend.onrender.com/oauth/instagram/start"));
        assert!(check("https://github.com/pratapsinghabhishek/instagram-mcp-bridge/releases"));
        assert!(check("mailto:someone@example.com"));
    }

    #[test]
    fn loopback_and_internals_stay_in_app() {
        assert!(!check("http://127.0.0.1:8791/?t=abc"));
        assert!(!check("http://localhost:8791/"));
        assert!(!check("http://tauri.localhost/index.html"));
        assert!(!check("about:blank"));
        assert!(!check("tauri://localhost/uninstall.html"));
    }
}
