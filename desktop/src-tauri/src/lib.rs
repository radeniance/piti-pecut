use serde::Serialize;
use std::env;
use std::path::PathBuf;
use std::process::Command;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Debug, Serialize)]
pub struct DispatchResponse {
    pub status: String,
    pub message: String,
    pub conversation_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RuntimeConfig {
    pub brain_url: Option<String>,
    pub api_secret: Option<String>,
}

#[tauri::command]
fn get_runtime_config() -> RuntimeConfig {
    let brain_url = env::var("PINIANCE_BRAIN_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let api_secret = env::var("PINIANCE_API_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    RuntimeConfig {
        brain_url,
        api_secret,
    }
}

/// PRD Section 3.5 security boundary check: blocks destructive, power, external-send, or arbitrary shell tasks
/// until Bos explicitly confirms.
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

/// Strict allowlist mapping voice app names to safe Windows launch targets.
pub fn resolve_whitelisted_app(name: &str) -> Option<&'static str> {
    match name.trim().to_lowercase().as_str() {
        "chrome" | "google chrome" => Some("chrome"),
        "whatsapp" | "wa" => Some("whatsapp:"),
        "spotify" => Some("spotify:"),
        "vscode" | "vs code" | "code" => Some("code"),
        "discord" => Some("discord:"),
        "explorer" | "file explorer" => Some("explorer"),
        "notepad" => Some("notepad"),
        "terminal" | "windows terminal" => Some("wt"),
        "calculator" | "kalkulator" => Some("calc"),
        _ => None,
    }
}

/// Strict allowlist for auto-opening safe URLs from voice or OTW -> HOME arrival.
pub fn is_safe_url(url: &str) -> bool {
    let trimmed = url.trim();
    let lower = trimmed.to_lowercase();
    if lower.starts_with("http://localhost:") || lower.starts_with("http://127.0.0.1:") {
        return true;
    }
    if !lower.starts_with("https://") {
        return false;
    }
    let prefixes = [
        "https://meet.google.com/",
        "https://teams.microsoft.com/",
        "https://zoom.us/",
        "https://lms.telkomuniversity.ac.id",
        "https://github.com",
        "https://drive.google.com",
        "https://docs.google.com",
        "https://calendar.google.com",
        "https://mail.google.com",
        "https://www.youtube.com",
        "https://youtube.com",
        "https://m.youtube.com",
        "https://music.youtube.com",
        "https://youtu.be/",
        "https://vercel.com",
        "https://supabase.com",
        "https://gemini.google.com",
        "https://den.my.id",
    ];
    prefixes.iter().any(|p| lower.starts_with(p)) || lower.contains(".zoom.us/")
}

/// Maps media control action names to Windows virtual key codes.
pub fn media_virtual_key(action: &str) -> Option<&'static str> {
    match action.trim().to_lowercase().as_str() {
        "volume_up" => Some("0xAF"),
        "volume_down" => Some("0xAE"),
        "mute_toggle" => Some("0xAD"),
        "play_pause" => Some("0xB3"),
        "next_track" => Some("0xB0"),
        "prev_track" => Some("0xB1"),
        _ => None,
    }
}

/// Fits the transparent overlay exactly to the primary monitor without using Win32 maximized state.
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
    let _ = win.set_ignore_cursor_events(click_through);
}

fn hide_overlay_window(win: &WebviewWindow) {
    let _ = win.set_ignore_cursor_events(true);
    let _ = win.hide();
}

#[tauri::command]
async fn create_live_session(brain_url: String, api_secret: String) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/live/session", brain_url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let resp = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("X-PiNiance-Secret", api_secret)
        .json(&serde_json::json!({ "mode": "desktop_tauri_overlay" }))
        .send()
        .await
        .map_err(|e| format!("brain session request failed: {e}"))?;

    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    if !status.is_success() {
        let msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown backend error");
        return Err(format!("Brain HTTP {status}: {msg}"));
    }
    Ok(body)
}

#[tauri::command]
async fn exchange_webrtc_sdp(
    interaction_id: String,
    auth_token: String,
    offer_sdp: String,
) -> Result<String, String> {
    let endpoint = format!(
        "https://generativelanguage.googleapis.com/v1beta/interactions/{}:webrtc",
        interaction_id.trim()
    );
    let client = reqwest::Client::new();
    let resp = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("x-goog-api-key", auth_token)
        .json(&serde_json::json!({ "offer_sdp": offer_sdp }))
        .send()
        .await
        .map_err(|e| format!("gemini webrtc sdp request failed: {e}"))?;

    let status = resp.status();
    let raw = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Gemini WebRTC HTTP {status}: {raw}"));
    }
    let json: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    json.get("answer_sdp")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "missing answer_sdp in Gemini response".to_string())
}

#[tauri::command]
async fn call_brain_tool(
    brain_url: String,
    api_secret: String,
    name: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/live/tool-call", brain_url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let resp = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("X-PiNiance-Secret", api_secret)
        .json(&serde_json::json!({ "name": name, "args": args }))
        .send()
        .await
        .map_err(|e| format!("brain tool-call failed: {e}"))?;

    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    if !status.is_success() {
        let msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown backend tool error");
        return Err(format!("Brain tool HTTP {status}: {msg}"));
    }
    Ok(body)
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
fn open_app(apps: Vec<String>) -> Result<Vec<String>, String> {
    let mut launched = Vec::new();
    for raw in apps {
        if let Some(target) = resolve_whitelisted_app(&raw) {
            #[cfg(target_os = "windows")]
            {
                Command::new("cmd")
                    .args(["/C", "start", "", target])
                    .spawn()
                    .map_err(|e| format!("failed to launch {raw}: {e}"))?;
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = target;
            }
            launched.push(raw);
        }
    }
    if launched.is_empty() {
        return Err("No whitelisted applications matched request".into());
    }
    Ok(launched)
}

#[tauri::command]
fn open_meeting_url(url: String) -> Result<(), String> {
    open_url(url)
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !is_safe_url(&url) {
        return Err("URL rejected: domain is not in PiNiance's safe allowlist".into());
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
fn media_control(action: String) -> Result<String, String> {
    let vk = media_virtual_key(&action)
        .ok_or_else(|| format!("unsupported media action: {action}"))?;
    #[cfg(target_os = "windows")]
    {
        let repeats = if action == "volume_up" || action == "volume_down" {
            3
        } else {
            1
        };
        let ps_cmd = format!(
            "$ws = New-Object -ComObject WScript.Shell; 1..{repeats} | ForEach-Object {{ $ws.SendKeys([char]{vk}) }}"
        );
        Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = vk;
    }
    Ok(action)
}

#[tauri::command]
fn power_action(action: String, confirmed: bool) -> Result<DispatchResponse, String> {
    let clean = action.trim().to_lowercase();
    if clean != "lock" && clean != "sleep" {
        return Err("power_action only supports 'lock' or 'sleep'".into());
    }
    if !confirmed {
        return Ok(DispatchResponse {
            status: "confirmation_required".into(),
            message: format!("Konfirmasi dulu Bos: beneran mau {clean} laptop sekarang?"),
            conversation_id: None,
        });
    }
    #[cfg(target_os = "windows")]
    {
        match clean.as_str() {
            "lock" => {
                Command::new("rundll32.exe")
                    .args(["user32.dll,LockWorkStation"])
                    .spawn()
                    .map_err(|e| e.to_string())?;
            }
            "sleep" => {
                Command::new("rundll32.exe")
                    .args(["powrprof.dll,SetSuspendState", "0,1,0"])
                    .spawn()
                    .map_err(|e| e.to_string())?;
            }
            _ => {}
        }
    }
    Ok(DispatchResponse {
        status: "executed".into(),
        message: format!("Menjalankan {clean} laptop, Bos."),
        conversation_id: None,
    })
}

/// Locates the local Google Antigravity CLI (`agy.exe`) via explicit env var, standard %LOCALAPPDATA% path, or PATH.
pub fn resolve_agy_binary() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("AGY_BINARY") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app) = env::var("LOCALAPPDATA") {
            let standard = PathBuf::from(local_app).join("agy").join("bin").join("agy.exe");
            if standard.is_file() {
                return Some(standard);
            }
        }
    }

    if let Some(paths) = env::var_os("PATH") {
        let exe_name = if cfg!(target_os = "windows") { "agy.exe" } else { "agy" };
        for dir in env::split_paths(&paths) {
            let cand = dir.join(exe_name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }

    None
}

fn summarize_output(raw: &str, max_chars: usize) -> String {
    let cleaned = raw.trim();
    if cleaned.chars().count() <= max_chars {
        return cleaned.to_string();
    }
    let prefix: String = cleaned.chars().take(max_chars).collect();
    format!("{prefix}...")
}

#[tauri::command]
async fn dispatch_antigravity(
    app: AppHandle,
    task: String,
    confirmed: bool,
    brain_url: Option<String>,
    api_secret: Option<String>,
) -> Result<DispatchResponse, String> {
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

    // Primary bridge: run local `agy.exe --print` asynchronously in background without blocking Live Voice.
    if let Some(agy_bin) = resolve_agy_binary() {
        let task_owned = clean.to_string();
        let brain_base = brain_url
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "http://localhost:8090".to_string());
        let secret = api_secret
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "dev-local-secret".to_string());

        tauri::async_runtime::spawn(async move {
            let task_for_cmd = task_owned.clone();
            let bin_for_cmd = agy_bin.clone();
            let exec_res = tauri::async_runtime::spawn_blocking(move || {
                let mut cmd = Command::new(&bin_for_cmd);
                cmd.args([
                    "--print",
                    &task_for_cmd,
                    "--output-format",
                    "text",
                    "--print-timeout",
                    "5m",
                ]);
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
                }
                cmd.output()
            })
            .await;

            let (ok, summary) = match exec_res {
                Ok(Ok(output)) => {
                    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    if output.status.success() {
                        let text = if !stdout.is_empty() {
                            stdout
                        } else {
                            "Tugas selesai dieksekusi oleh Antigravity CLI.".to_string()
                        };
                        (true, summarize_output(&text, 600))
                    } else {
                        let err_txt = if !stderr.is_empty() {
                            stderr
                        } else if !stdout.is_empty() {
                            stdout
                        } else {
                            format!("agy CLI keluar dengan kode {:?}", output.status.code())
                        };
                        (false, summarize_output(&err_txt, 600))
                    }
                }
                Ok(Err(e)) => (false, format!("Gagal menjalankan agy CLI: {e}")),
                Err(e) => (false, format!("Task agy CLI terhenti: {e}")),
            };

            // Wake overlay in click-through mode and emit result to frontend UI.
            if let Some(win) = app.get_webview_window("overlay") {
                show_overlay_window(&win, true);
            }
            let _ = app.emit(
                "piniance-agy-result",
                serde_json::json!({
                    "ok": ok,
                    "task": task_owned,
                    "summary": summary,
                }),
            );

            // Report completion to PiNiance Brain -> Audit Log + PWA Toast + Telegram Bot push!
            let report_url = format!("{}/api/antigravity/report", brain_base.trim_end_matches('/'));
            let client = reqwest::Client::new();
            let _ = client
                .post(&report_url)
                .header("Content-Type", "application/json")
                .header("X-PiNiance-Secret", secret)
                .json(&serde_json::json!({
                    "task": task_owned,
                    "ok": ok,
                    "summary": summary,
                }))
                .send()
                .await;
        });

        return Ok(DispatchResponse {
            status: "delegated".into(),
            message: format!("Sip Bos, lagi dikerjain Antigravity lokal via agy CLI: \"{clean}\". Hasilnya nanti langsung muncul di overlay & Telegram."),
            conversation_id: None,
        });
    }

    // Legacy fallback: direct Antigravity Language Server HTTP RPC when env vars are present.
    let ls_addr = env::var("ANTIGRAVITY_LS_ADDRESS").unwrap_or_default();
    let csrf = env::var("ANTIGRAVITY_CSRF_TOKEN").unwrap_or_default();
    if ls_addr.is_empty() || csrf.is_empty() {
        return Ok(DispatchResponse {
            status: "queued_local".into(),
            message: format!(
                "agy.exe belum ditemukan di PATH atau %LOCALAPPDATA%\\agy\\bin\\agy.exe. Perintah ditahan: \"{clean}\""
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
        message: format!("Sip Bos, diteruskan ke Antigravity lokal: \"{clean}\""),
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
            if let Some(win) = app.get_webview_window("overlay") {
                fit_overlay_to_monitor(&win);
                hide_overlay_window(&win);
            }

            let ptt_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
            let _ = app.global_shortcut().register(ptt_shortcut);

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
                                .args(["/C", "start", "", "http://localhost:8090"])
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
            get_runtime_config,
            create_live_session,
            exchange_webrtc_sdp,
            call_brain_tool,
            set_click_through,
            show_overlay,
            hide_overlay,
            open_app,
            open_url,
            open_meeting_url,
            media_control,
            power_action,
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
    fn test_whitelisted_apps() {
        assert_eq!(resolve_whitelisted_app("chrome"), Some("chrome"));
        assert_eq!(resolve_whitelisted_app("WhatsApp"), Some("whatsapp:"));
        assert_eq!(resolve_whitelisted_app("spotify"), Some("spotify:"));
        assert_eq!(resolve_whitelisted_app("vscode"), Some("code"));
        assert_eq!(resolve_whitelisted_app("powershell"), None);
        assert_eq!(resolve_whitelisted_app("cmd.exe"), None);
    }

    #[test]
    fn test_safe_urls() {
        assert!(is_safe_url("https://meet.google.com/abc-defg-hij"));
        assert!(is_safe_url("https://lms.telkomuniversity.ac.id/my/"));
        assert!(is_safe_url("https://us05web.zoom.us/j/12345"));
        assert!(is_safe_url("https://www.youtube.com"));
        assert!(is_safe_url("https://youtu.be/dQw4w9WgXcQ"));
        assert!(!is_safe_url("http://evil.example.com/phish"));
        assert!(!is_safe_url("file:///C:/Windows/System32/calc.exe"));
    }

    #[test]
    fn test_power_action_confirmation_gate() {
        let res = power_action("sleep".into(), false).unwrap();
        assert_eq!(res.status, "confirmation_required");
        assert!(power_action("format".into(), true).is_err());
    }

    #[test]
    fn test_summarize_output_utf8_safe() {
        let short = summarize_output("  Halo Bos  ", 20);
        assert_eq!(short, "Halo Bos");
        let long = summarize_output("🚀✅🔥🎉🌟", 3);
        assert_eq!(long, "🚀✅🔥...");
    }
}
