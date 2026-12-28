use serde::Serialize;
use std::env;
use std::process::Command;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Debug, Serialize)]
pub struct DispatchResponse {
    pub status: String,
    pub message: String,
    pub conversation_id: Option<String>,
}

/// PRD Section 3.5 security boundary check: blocks destructive, power, external-send, or arbitrary shell tasks
/// until Mandor explicitly confirms.
pub fn is_confirmation_gated(task: &str) -> bool {
    let lower = task.to_lowercase();
    let gated_terms = [
        "hapus ",
        "delete ",
        "rm ",
        "remove ",
        "format ",
        "wipe ",
        "overwrite ",
        "timpa ",
        "shutdown",
        "restart",
        "reboot",
        "matikan laptop",
        "matikan pc",
        "kirim email",
        "send email",
        "kirim wa",
        "send whatsapp",
        "powershell",
        "cmd.exe",
    ];
    gated_terms.iter().any(|kw| lower.contains(kw))
}

/// Strict allowlist for auto-opening meeting links on OTW -> HOME arrival.
pub fn is_safe_meeting_url(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.starts_with("https://meet.google.com/")
        || trimmed.starts_with("https://teams.microsoft.com/")
        || (trimmed.starts_with("https://") && trimmed.contains(".zoom.us/"))
        || trimmed.starts_with("https://zoom.us/")
}

/// Fits the transparent overlay exactly to the primary monitor without using Win32 maximized state
/// (which conflicts with transparent click-through layered windows on Windows 11).
fn fit_overlay_to_monitor(win: &WebviewWindow) {
    if let Ok(Some(monitor)) = win.primary_monitor() {
        let pos = monitor.position();
        let size = monitor.size();
        let _ = win.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = win.set_size(PhysicalSize::new(size.width, size.height));
    }
}

fn show_overlay_window(win: &WebviewWindow, click_through: bool) {
    fit_overlay_to_monitor(win);
    let _ = win.set_ignore_cursor_events(click_through);
    let _ = win.set_focusable(!click_through);
    let _ = win.show();
    // Re-apply cursor passthrough after show() so WebView2's child HWND honors it reliably on Windows 11.
    let _ = win.set_ignore_cursor_events(click_through);
}

fn hide_overlay_window(win: &WebviewWindow) {
    let _ = win.set_ignore_cursor_events(true);
    let _ = win.hide();
}

#[tauri::command]
fn set_click_through(window: WebviewWindow, ignore: bool) -> Result<(), String> {
    window.set_focusable(!ignore).map_err(|e| e.to_string())?;
    window
        .set_ignore_cursor_events(ignore)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn show_overlay(window: WebviewWindow, click_through: bool) -> Result<(), String> {
    show_overlay_window(&window, click_through);
    Ok(())
}

#[tauri::command]
fn hide_overlay(window: WebviewWindow) -> Result<(), String> {
    hide_overlay_window(&window);
    Ok(())
}

#[tauri::command]
fn open_meeting_url(url: String) -> Result<(), String> {
    if !is_safe_meeting_url(&url) {
        return Err("URL rejected: only HTTPS Google Meet, Zoom, and Teams links are auto-allowed".into());
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = url;
    }
    Ok(())
}

#[tauri::command]
async fn dispatch_antigravity(task: String, confirmed: bool) -> Result<DispatchResponse, String> {
    let clean = task.trim();
    if clean.is_empty() {
        return Err("task cannot be empty".into());
    }

    if !confirmed && is_confirmation_gated(clean) {
        return Ok(DispatchResponse {
            status: "confirmation_required".into(),
            message: format!("Aksi sensitif ditahan sebelum konfirmasi eksplisit: \"{clean}\""),
            conversation_id: None,
        });
    }

    let ls_addr = env::var("ANTIGRAVITY_LS_ADDRESS").unwrap_or_default();
    let csrf = env::var("ANTIGRAVITY_CSRF_TOKEN").unwrap_or_default();
    if ls_addr.is_empty() || csrf.is_empty() {
        return Ok(DispatchResponse {
            status: "queued_local".into(),
            message: format!(
                "Perintah dicatat (set ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN untuk auto-spawn Antigravity): \"{clean}\""
            ),
            conversation_id: None,
        });
    }

    let endpoint = format!(
        "http://{ls_addr}/product.v1.ConversationService/CreateConversation"
    );
    let body = serde_json::json!({
        "title": format!("PiNiance Voice: {}", clean.chars().take(48).collect::<String>()),
        "model": "flash",
        "tags": ["piniance-overlay"],
        "prompt": [{ "text": clean }]
    });

    let client = reqwest::Client::new();
    let resp = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("Connect-Protocol-Version", "1")
        .header("x-antigravity-csrf-token", csrf)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("Antigravity ConversationService HTTP {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.unwrap_or_default();
    let conv_id = json
        .get("conversation")
        .and_then(|c| c.get("id"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Ok(DispatchResponse {
        status: "delegated".into(),
        message: format!("Sip, diteruskan ke Antigravity lokal: \"{clean}\""),
        conversation_id: conv_id,
    })
}

pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    let state = match event.state() {
                        ShortcutState::Pressed => {
                            // Reveal transparent click-through overlay immediately on Hold-to-Talk press
                            if let Some(win) = app.get_webview_window("overlay") {
                                show_overlay_window(&win, true);
                            }
                            "pressed"
                        }
                        ShortcutState::Released => "released",
                    };
                    let _ = app.emit(
                        "piniance-hotkey",
                        serde_json::json!({ "state": state }),
                    );
                })
                .build(),
        )
        .setup(|app| {
            // Keep overlay strictly hidden & click-through on launch so desktop is never blocked!
            if let Some(win) = app.get_webview_window("overlay") {
                fit_overlay_to_monitor(&win);
                hide_overlay_window(&win);
            }

            // Register Global Hold-to-Talk Shortcut: Ctrl+Shift+Space
            let ptt_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
            let _ = app.global_shortcut().register(ptt_shortcut);

            // Build System Tray menu
            let preview_overlay = MenuItem::with_id(app, "preview_overlay", "Show Overlay (Click-Through)", true, None::<&str>)?;
            let toggle_interactive = MenuItem::with_id(app, "toggle_interactive", "Show Overlay (Interactive)", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide_overlay", "Hide Overlay", true, None::<&str>)?;
            let toggle_mode = MenuItem::with_id(app, "toggle_mode", "Switch Hold-to-Talk / Hands-Free", true, None::<&str>)?;
            let open_dashboard = MenuItem::with_id(app, "open_dashboard", "Open PiNiance PWA Dashboard", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit PiNiance Overlay", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &preview_overlay,
                    &toggle_interactive,
                    &hide_item,
                    &toggle_mode,
                    &open_dashboard,
                    &quit,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::new().menu(&menu);
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "preview_overlay" => {
                        if let Some(win) = app.get_webview_window("overlay") {
                            show_overlay_window(&win, true);
                        }
                        let _ = app.emit("piniance-tray", serde_json::json!({ "action": "preview_overlay" }));
                    }
                    "toggle_interactive" => {
                        if let Some(win) = app.get_webview_window("overlay") {
                            show_overlay_window(&win, false);
                        }
                        let _ = app.emit("piniance-tray", serde_json::json!({ "action": "toggle_interactive" }));
                    }
                    "hide_overlay" => {
                        if let Some(win) = app.get_webview_window("overlay") {
                            hide_overlay_window(&win);
                        }
                        let _ = app.emit("piniance-tray", serde_json::json!({ "action": "hide_overlay" }));
                    }
                    "toggle_mode" => {
                        let _ = app.emit("piniance-tray", serde_json::json!({ "action": "toggle_mode" }));
                    }
                    "open_dashboard" => {
                        #[cfg(target_os = "windows")]
                        {
                            let _ = Command::new("cmd")
                                .args(["/C", "start", "", "http://localhost:5173"])
                                .spawn();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_click_through,
            show_overlay,
            hide_overlay,
            open_meeting_url,
            dispatch_antigravity
        ])
        .run(tauri::generate_context!())
        .expect("error while running PiNiance Tauri overlay");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_security_policy() {
        assert!(!is_confirmation_gated("cek modul praktikum S4H00 di LMS"));
        assert!(is_confirmation_gated("hapus folder downloads sekarang"));
        assert!(is_confirmation_gated("kirim email ke dosen sekarang"));
        assert!(is_confirmation_gated("shutdown laptop"));
    }

    #[test]
    fn test_safe_meeting_url() {
        assert!(is_safe_meeting_url("https://meet.google.com/abc-defg-hij"));
        assert!(is_safe_meeting_url("https://us05web.zoom.us/j/12345"));
        assert!(!is_safe_meeting_url("http://evil.example.com/phish"));
        assert!(!is_safe_meeting_url("file:///C:/Windows/System32/calc.exe"));
    }
}
