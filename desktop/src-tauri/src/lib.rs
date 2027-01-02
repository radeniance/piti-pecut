mod skydive;

use serde::Serialize;
use std::env;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent,
};

const PTT_CTRL_SHIFT_SPACE: u8 = 0;
const PTT_RIGHT_ALT: u8 = 1;
const PTT_CTRL_ALT_SPACE: u8 = 2;
const PTT_F9: u8 = 3;

static ACTIVE_PTT_MODE: AtomicU8 = AtomicU8::new(PTT_CTRL_SHIFT_SPACE);

/// Maps preset identifier string to (mode_id, human_label).
pub fn parse_ptt_preset(preset: &str) -> Option<(u8, &'static str)> {
    match preset.trim().to_lowercase().as_str() {
        "ctrl_shift_space" | "ctrl+shift+space" => Some((PTT_CTRL_SHIFT_SPACE, "Ctrl+Shift+Space")),
        "right_alt" | "alt_right" | "alt kanan" => Some((PTT_RIGHT_ALT, "Right Alt")),
        "ctrl_alt_space" | "ctrl+alt+space" => Some((PTT_CTRL_ALT_SPACE, "Ctrl+Alt+Space")),
        "f9" => Some((PTT_F9, "F9")),
        _ => None,
    }
}

pub fn ptt_preset_key(mode: u8) -> &'static str {
    match mode {
        PTT_RIGHT_ALT => "right_alt",
        PTT_CTRL_ALT_SPACE => "ctrl_alt_space",
        PTT_F9 => "f9",
        _ => "ctrl_shift_space",
    }
}

pub fn ptt_preset_label(mode: u8) -> &'static str {
    match mode {
        PTT_RIGHT_ALT => "Right Alt",
        PTT_CTRL_ALT_SPACE => "Ctrl+Alt+Space",
        PTT_F9 => "F9",
        _ => "Ctrl+Shift+Space",
    }
}

#[cfg(target_os = "windows")]
#[link(name = "user32")]
extern "system" {
    fn GetAsyncKeyState(vkey: i32) -> i16;
    fn GetForegroundWindow() -> isize;
    fn GetWindowTextW(hwnd: isize, lp_string: *mut u16, n_max_count: i32) -> i32;
    fn GetWindowThreadProcessId(hwnd: isize, lpdw_process_id: *mut u32) -> u32;
}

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

/// Strict allowlist mapping voice app names to (Windows process image name, allow_force_kill).
/// Editors (vscode, notepad) stay graceful-only so unsaved work is never lost.
pub fn resolve_closable_process(name: &str) -> Option<(&'static str, bool)> {
    match name.trim().to_lowercase().as_str() {
        "chrome" | "google chrome" => Some(("chrome.exe", false)),
        "discord" => Some(("Discord.exe", true)),
        "spotify" => Some(("Spotify.exe", true)),
        "whatsapp" | "wa" => Some(("WhatsApp.exe", true)),
        "vscode" | "vs code" | "code" => Some(("Code.exe", false)),
        "notepad" => Some(("notepad.exe", false)),
        "terminal" | "windows terminal" => Some(("WindowsTerminal.exe", false)),
        "calculator" | "kalkulator" => Some(("CalculatorApp.exe", true)),
        _ => None,
    }
}

/// Resolves the PiNiance repository workspace root for `agy --add-dir` and `scripts/browser-pilot.mjs`.
pub fn resolve_workspace_dir() -> PathBuf {
    if let Ok(explicit) = env::var("PINIANCE_WORKSPACE_DIR") {
        let p = PathBuf::from(explicit.trim());
        if p.is_dir() {
            return p;
        }
    }
    if let Ok(exe) = env::current_exe() {
        // Walk up from desktop/src-tauri/target/release/piniance-desktop.exe -> repo root
        let mut cur = exe.parent();
        for _ in 0..6 {
            if let Some(dir) = cur {
                if dir.join("scripts").join("browser-pilot.mjs").is_file() {
                    return dir.to_path_buf();
                }
                cur = dir.parent();
            }
        }
    }
    let fallback = PathBuf::from(r"d:\DATA CODING\piti-pecut");
    if fallback.is_dir() {
        return fallback;
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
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

fn show_overlay_window(win: &WebviewWindow, _click_through: bool) {
    fit_overlay_to_monitor(win);
    // Overlay window is ALWAYS strictly click-through so it never traps desktop mouse input!
    let _ = win.set_ignore_cursor_events(true);
    let _ = win.set_focusable(false);
    let _ = win.show();
    let _ = win.set_ignore_cursor_events(true);
}

fn hide_overlay_window(win: &WebviewWindow) {
    let _ = win.set_ignore_cursor_events(true);
    let _ = win.hide();
}

fn reveal_control_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("control") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn set_ptt_hotkey(app: AppHandle, preset: String) -> Result<String, String> {
    let (mode, label) = parse_ptt_preset(&preset)
        .ok_or_else(|| format!("unsupported hotkey preset: {preset}"))?;
    ACTIVE_PTT_MODE.store(mode, Ordering::Relaxed);
    let _ = app.emit(
        "piniance-config-updated",
        serde_json::json!({
            "ptt_hotkey": ptt_preset_key(mode),
            "ptt_label": label
        }),
    );
    Ok(label.to_string())
}

#[tauri::command]
fn get_desktop_diagnostics() -> serde_json::Value {
    let agy = resolve_agy_binary();
    let workspace = resolve_workspace_dir();
    let pilot_script = workspace.join("scripts").join("browser-pilot.mjs");
    let uia_script = workspace.join("scripts").join("win-uia.ps1");
    let mode = ACTIVE_PTT_MODE.load(Ordering::Relaxed);
    serde_json::json!({
        "agy_found": agy.is_some(),
        "agy_path": agy.map(|p| p.display().to_string()),
        "pilot_found": pilot_script.is_file(),
        "uia_found": uia_script.is_file(),
        "skydive_enabled": skydive::SKYDIVE_ENABLED.load(Ordering::Relaxed),
        "skydive_running": skydive::SKYDIVE_RUNNING.load(Ordering::Relaxed),
        "skydive_planner_mode": skydive::planner_mode_key(skydive::SKYDIVE_PLANNER_MODE.load(Ordering::Relaxed)),
        "workspace_dir": workspace.display().to_string(),
        "ptt_hotkey": ptt_preset_key(mode),
        "ptt_label": ptt_preset_label(mode)
    })
}

#[tauri::command]
fn skydive_start(
    app: AppHandle,
    goal: String,
    max_steps: Option<usize>,
    brain_url: Option<String>,
    api_secret: Option<String>,
) -> Result<serde_json::Value, String> {
    let base = brain_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "http://localhost:8090".to_string());
    let secret = api_secret
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "dev-local-secret".to_string());
    skydive::spawn_skydive_run(
        app,
        goal,
        max_steps.unwrap_or(35),
        base,
        secret,
        resolve_workspace_dir(),
        resolve_agy_binary(),
    )
}

#[tauri::command]
fn skydive_set_planner_mode(mode: String) -> Result<String, String> {
    let parsed = skydive::parse_planner_mode(&mode)
        .ok_or_else(|| format!("unsupported planner mode: {mode}"))?;
    skydive::SKYDIVE_PLANNER_MODE.store(parsed, Ordering::SeqCst);
    Ok(skydive::planner_mode_key(parsed).to_string())
}

#[tauri::command]
async fn fetch_brain_memories(brain_url: String, api_secret: String) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/memories", brain_url.trim_end_matches('/'));
    let resp = reqwest::Client::new()
        .get(&endpoint)
        .header("X-PiNiance-Secret", api_secret)
        .send()
        .await
        .map_err(|e| format!("fetch memories failed: {e}"))?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    Ok(body)
}

#[tauri::command]
async fn delete_brain_memory(brain_url: String, api_secret: String, id: i64) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/memories/{id}", brain_url.trim_end_matches('/'));
    let resp = reqwest::Client::new()
        .delete(&endpoint)
        .header("X-PiNiance-Secret", api_secret)
        .send()
        .await
        .map_err(|e| format!("delete memory failed: {e}"))?;
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    Ok(body)
}

#[tauri::command]
async fn fetch_brain_skills(brain_url: String, api_secret: String) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/skills", brain_url.trim_end_matches('/'));
    let resp = reqwest::Client::new()
        .get(&endpoint)
        .header("X-PiNiance-Secret", api_secret)
        .send()
        .await
        .map_err(|e| format!("fetch skills failed: {e}"))?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    Ok(body)
}

#[tauri::command]
async fn delete_brain_skill(brain_url: String, api_secret: String, slug: String) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/skills/{slug}", brain_url.trim_end_matches('/'));
    let resp = reqwest::Client::new()
        .delete(&endpoint)
        .header("X-PiNiance-Secret", api_secret)
        .send()
        .await
        .map_err(|e| format!("delete skill failed: {e}"))?;
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    Ok(body)
}

#[tauri::command]
async fn trigger_brain_reflection(
    brain_url: String,
    api_secret: String,
    transcript: Vec<String>,
    force: bool,
) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/memory/reflect", brain_url.trim_end_matches('/'));
    let resp = reqwest::Client::new()
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("X-PiNiance-Secret", api_secret)
        .json(&serde_json::json!({ "transcript": transcript, "force": force }))
        .send()
        .await
        .map_err(|e| format!("reflect failed: {e}"))?;
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    Ok(body)
}

#[tauri::command]
fn skydive_stop(app: AppHandle, reason: Option<String>) -> Result<(), String> {
    skydive::trigger_abort(
        &app,
        reason.as_deref().unwrap_or("SkyDive dihentikan dari Control Center."),
    );
    Ok(())
}

#[tauri::command]
fn skydive_resolve_confirm(approve: bool) -> bool {
    skydive::resolve_confirm(approve)
}

#[tauri::command]
fn skydive_set_enabled(app: AppHandle, enabled: bool) -> bool {
    skydive::SKYDIVE_ENABLED.store(enabled, Ordering::SeqCst);
    if !enabled && skydive::SKYDIVE_RUNNING.load(Ordering::Relaxed) {
        skydive::trigger_abort(&app, "SkyDive dimatikan dari Control Center.");
    }
    enabled
}

#[tauri::command]
fn open_control_center(app: AppHandle) -> Result<(), String> {
    reveal_control_window(&app);
    Ok(())
}

#[tauri::command]
fn hide_control_center(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("control") {
        let _ = win.hide();
    }
    Ok(())
}

#[tauri::command]
fn emit_desktop_sync(app: AppHandle, event: String, payload: serde_json::Value) -> Result<(), String> {
    app.emit(&event, payload).map_err(|e| e.to_string())
}

#[tauri::command]
async fn fetch_brain_state(brain_url: String, api_secret: String) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/state", brain_url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let resp = client
        .get(&endpoint)
        .header("X-PiNiance-Secret", api_secret)
        .send()
        .await
        .map_err(|e| format!("brain state request failed: {e}"))?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    if !status.is_success() {
        let msg = body.get("error").and_then(|v| v.as_str()).unwrap_or("brain error");
        return Err(format!("HTTP {status}: {msg}"));
    }
    Ok(body)
}

#[tauri::command]
async fn save_brain_persona(
    brain_url: String,
    api_secret: String,
    voice_name: String,
    persona_prompt: String,
) -> Result<serde_json::Value, String> {
    let endpoint = format!("{}/api/persona", brain_url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let resp = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("X-PiNiance-Secret", api_secret)
        .json(&serde_json::json!({
            "voice_name": voice_name,
            "persona_prompt": persona_prompt
        }))
        .send()
        .await
        .map_err(|e| format!("save persona failed: {e}"))?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    if !status.is_success() {
        let msg = body.get("error").and_then(|v| v.as_str()).unwrap_or("persona save error");
        return Err(format!("HTTP {status}: {msg}"));
    }
    Ok(body)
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
fn close_app(apps: Vec<String>) -> Result<Vec<String>, String> {
    let mut closed = Vec::new();
    for raw in apps {
        if let Some((image_name, allow_force)) = resolve_closable_process(&raw) {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                let mut cmd = Command::new("taskkill");
                if allow_force {
                    cmd.args(["/IM", image_name, "/T", "/F"]);
                } else {
                    cmd.args(["/IM", image_name]);
                }
                cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
                let _ = cmd.output();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = (image_name, allow_force);
            }
            closed.push(raw);
        }
    }
    if closed.is_empty() {
        return Err("No closable whitelisted applications matched request".into());
    }
    Ok(closed)
}

#[tauri::command]
fn get_active_window() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd == 0 {
                return Ok(serde_json::json!({
                    "ok": true,
                    "title": "(Desktop / tidak ada jendela aktif)",
                    "pid": 0
                }));
            }
            let mut buf = [0u16; 512];
            let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            let title = if len > 0 {
                String::from_utf16_lossy(&buf[..len as usize])
            } else {
                "(Jendela tanpa judul)".to_string()
            };
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            return Ok(serde_json::json!({
                "ok": true,
                "title": title,
                "pid": pid
            }));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(serde_json::json!({
            "ok": true,
            "title": "Unsupported OS",
            "pid": 0
        }))
    }
}

#[tauri::command]
async fn browser_pilot(
    action: String,
    query: Option<String>,
    url: Option<String>,
) -> Result<serde_json::Value, String> {
    let clean_action = action.trim().to_lowercase();
    let allowed = [
        "yt_music_play",
        "yt_music_queue",
        "yt_music_toggle",
        "youtube_play",
        "open_and_highlight",
    ];
    if !allowed.contains(&clean_action.as_str()) {
        return Err(format!("unsupported browser_pilot action: {clean_action}"));
    }

    let arg = if clean_action == "open_and_highlight" {
        let target_url = url.unwrap_or_default().trim().to_string();
        if !is_safe_url(&target_url) {
            return Err("URL rejected: domain is not in PiNiance's safe allowlist".into());
        }
        target_url
    } else if clean_action == "yt_music_toggle" {
        String::new()
    } else {
        let q = query.unwrap_or_default().trim().to_string();
        if q.is_empty() {
            return Err("query is required for browser_pilot".into());
        }
        q
    };

    let workspace = resolve_workspace_dir();
    let script_path = workspace.join("scripts").join("browser-pilot.mjs");
    if !script_path.is_file() {
        return Err(format!(
            "browser-pilot.mjs tidak ditemukan di {}",
            script_path.display()
        ));
    }

    let exec_res = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("node");
        cmd.arg(&script_path).arg(&clean_action).arg(&arg);
        cmd.current_dir(&workspace);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        cmd.output()
    })
    .await
    .map_err(|e| format!("browser_pilot task join error: {e}"))?
    .map_err(|e| format!("failed to launch node browser-pilot.mjs: {e}"))?;

    let stdout = String::from_utf8_lossy(&exec_res.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&exec_res.stderr).trim().to_string();
    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&stdout) {
        return Ok(parsed);
    }
    if !exec_res.status.success() {
        return Err(if !stderr.is_empty() {
            stderr
        } else {
            format!("browser_pilot exited with {:?}", exec_res.status.code())
        });
    }
    Ok(serde_json::json!({
        "ok": true,
        "message": if !stdout.is_empty() { stdout } else { "Browser Pilot selesai dijalankan, Bos!".to_string() }
    }))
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
            let workspace_dir = resolve_workspace_dir();
            let exec_res = tauri::async_runtime::spawn_blocking(move || {
                let mut cmd = Command::new(&bin_for_cmd);
                cmd.args([
                    "--print",
                    &task_for_cmd,
                    "--mode",
                    "auto",
                    "--output-format",
                    "text",
                    "--print-timeout",
                    "5m",
                ]);
                if workspace_dir.is_dir() {
                    cmd.arg("--add-dir").arg(&workspace_dir);
                    cmd.current_dir(&workspace_dir);
                }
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
                        if stdout.is_empty() && !stderr.is_empty() {
                            (false, summarize_output(&stderr, 600))
                        } else if stdout.is_empty() {
                            (false, "Antigravity CLI selesai tanpa output apa pun.".to_string())
                        } else {
                            (true, summarize_output(&stdout, 600))
                        }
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
        .on_window_event(|win, event| {
            // Clicking X on the Control Center window hides it smoothly to System Tray instead of quitting!
            if win.label() == "control" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = win.hide();
                }
            }
        })
        .setup(|app| {
            if let Some(win) = app.get_webview_window("overlay") {
                fit_overlay_to_monitor(&win);
                hide_overlay_window(&win);
            }
            skydive::hide_stopbar(app.handle());

            // Unified real-time Hold-to-Talk key-state monitor (default: Ctrl+Shift+Space, hot-swappable from Control Center).
            #[cfg(target_os = "windows")]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    const VK_CONTROL: i32 = 0x11;
                    const VK_SHIFT: i32 = 0x10;
                    const VK_MENU: i32 = 0x12;
                    const VK_RMENU: i32 = 0xA5;
                    const VK_SPACE: i32 = 0x20;
                    const VK_ESCAPE: i32 = 0x1B;
                    const VK_F9: i32 = 0x78;

                    let key_down = |vk: i32| -> bool {
                        unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
                    };

                    let started = std::time::Instant::now();
                    let mut esc_state = skydive::DoubleEscState::default();
                    let mut was_down = false;
                    loop {
                        // Hard Kill Switch: Double-Esc within 1000ms immediately halts SkyDive & releases modifiers!
                        let now_ms = started.elapsed().as_millis() as u64;
                        if skydive::check_double_esc(key_down(VK_ESCAPE), now_ms, &mut esc_state)
                            && skydive::SKYDIVE_RUNNING.load(Ordering::Relaxed)
                        {
                            skydive::trigger_abort(&handle, "SkyDive dihentikan seketika oleh Bos (Double-Esc)!");
                        }

                        let mode = ACTIVE_PTT_MODE.load(Ordering::Relaxed);
                        let is_down = match mode {
                            PTT_RIGHT_ALT => key_down(VK_RMENU),
                            PTT_CTRL_ALT_SPACE => {
                                key_down(VK_CONTROL) && key_down(VK_MENU) && key_down(VK_SPACE)
                            }
                            PTT_F9 => key_down(VK_F9),
                            _ => key_down(VK_CONTROL) && key_down(VK_SHIFT) && key_down(VK_SPACE),
                        };

                        if is_down && !was_down {
                            was_down = true;
                            if let Some(win) = handle.get_webview_window("overlay") {
                                show_overlay_window(&win, true);
                            }
                            let _ = handle.emit(
                                "piniance-hotkey",
                                serde_json::json!({
                                    "state": "pressed",
                                    "key": ptt_preset_key(mode),
                                    "label": ptt_preset_label(mode)
                                }),
                            );
                        } else if !is_down && was_down {
                            was_down = false;
                            let _ = handle.emit(
                                "piniance-hotkey",
                                serde_json::json!({
                                    "state": "released",
                                    "key": ptt_preset_key(mode),
                                    "label": ptt_preset_label(mode)
                                }),
                            );
                        }
                        std::thread::sleep(Duration::from_millis(15));
                    }
                });
            }

            let open_control = MenuItem::with_id(app, "open_control", "Open PiNiance Control Center", true, None::<&str>)?;
            let toggle_mode = MenuItem::with_id(app, "toggle_mode", "Switch Hold-to-Talk / Hands-Free", true, None::<&str>)?;
            let open_dashboard = MenuItem::with_id(app, "open_dashboard", "Open Web Dashboard (localhost:8090)", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit PiNiance", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&open_control, &toggle_mode, &open_dashboard, &quit],
            )?;

            let mut tray_builder = TrayIconBuilder::new().menu(&menu);
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        reveal_control_window(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open_control" => reveal_control_window(app),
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
            get_desktop_diagnostics,
            set_ptt_hotkey,
            open_control_center,
            hide_control_center,
            emit_desktop_sync,
            fetch_brain_state,
            save_brain_persona,
            create_live_session,
            exchange_webrtc_sdp,
            call_brain_tool,
            set_click_through,
            show_overlay,
            hide_overlay,
            open_app,
            close_app,
            get_active_window,
            browser_pilot,
            open_url,
            open_meeting_url,
            media_control,
            power_action,
            dispatch_antigravity,
            skydive_start,
            skydive_stop,
            skydive_resolve_confirm,
            skydive_set_enabled,
            skydive_set_planner_mode,
            fetch_brain_memories,
            delete_brain_memory,
            fetch_brain_skills,
            delete_brain_skill,
            trigger_brain_reflection
        ])
        .run(tauri::generate_context!())
        .expect("error while running PiNiance Tauri desktop");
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
        assert_eq!(resolve_closable_process("discord"), Some(("Discord.exe", true)));
        assert_eq!(resolve_closable_process("vscode"), Some(("Code.exe", false)));
        assert_eq!(resolve_closable_process("explorer"), None);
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

    #[test]
    fn test_ptt_preset_parser() {
        assert_eq!(parse_ptt_preset("ctrl_shift_space"), Some((PTT_CTRL_SHIFT_SPACE, "Ctrl+Shift+Space")));
        assert_eq!(parse_ptt_preset("right_alt"), Some((PTT_RIGHT_ALT, "Right Alt")));
        assert_eq!(parse_ptt_preset("ctrl_alt_space"), Some((PTT_CTRL_ALT_SPACE, "Ctrl+Alt+Space")));
        assert_eq!(parse_ptt_preset("f9"), Some((PTT_F9, "F9")));
        assert_eq!(parse_ptt_preset("invalid_key"), None);
    }
}
