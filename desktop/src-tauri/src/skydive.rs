use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition};

pub const PLANNER_AUTO: u8 = 0;
pub const PLANNER_AGY_PRO: u8 = 1;

pub static SKYDIVE_ENABLED: AtomicBool = AtomicBool::new(true);
pub static SKYDIVE_RUNNING: AtomicBool = AtomicBool::new(false);
pub static SKYDIVE_ABORT: AtomicBool = AtomicBool::new(false);
pub static SKYDIVE_PLANNER_MODE: AtomicU8 = AtomicU8::new(PLANNER_AUTO);

pub fn planner_mode_key(mode: u8) -> &'static str {
    match mode {
        PLANNER_AGY_PRO => "agy_pro",
        _ => "auto",
    }
}

pub fn parse_planner_mode(raw: &str) -> Option<u8> {
    match raw.trim().to_lowercase().as_str() {
        "auto" | "fast" => Some(PLANNER_AUTO),
        "agy_pro" | "agy" | "pro" => Some(PLANNER_AGY_PRO),
        _ => None,
    }
}

static CONFIRM_TX: OnceLock<Mutex<Option<tokio::sync::oneshot::Sender<bool>>>> = OnceLock::new();
static UIA_WORKER: OnceLock<Mutex<Option<UiaWorker>>> = OnceLock::new();

fn confirm_slot() -> &'static Mutex<Option<tokio::sync::oneshot::Sender<bool>>> {
    CONFIRM_TX.get_or_init(|| Mutex::new(None))
}

fn uia_slot() -> &'static Mutex<Option<UiaWorker>> {
    UIA_WORKER.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Default)]
pub struct DoubleEscState {
    pub was_down: bool,
    pub last_press_ms: u64,
}

/// Pure Double-Esc (<1000ms) kill switch detector (Freefall safety invariant).
pub fn check_double_esc(is_down: bool, now_ms: u64, state: &mut DoubleEscState) -> bool {
    if is_down && !state.was_down {
        state.was_down = true;
        if state.last_press_ms > 0 && now_ms.saturating_sub(state.last_press_ms) <= 1000 {
            state.last_press_ms = 0;
            return true;
        }
        state.last_press_ms = now_ms;
    } else if !is_down {
        state.was_down = false;
    }
    false
}

/// "Your Input Wins" helper (retained for tests / optional future toggle).
#[allow(dead_code)]
pub fn has_human_override(
    expected_x: i32,
    expected_y: i32,
    actual_x: i32,
    actual_y: i32,
    threshold_px: i32,
) -> bool {
    let dx = (actual_x - expected_x).abs();
    let dy = (actual_y - expected_y).abs();
    dx > threshold_px || dy > threshold_px
}

/// Converts normalized [0..1000] coordinates to exact physical monitor pixel coordinates.
pub fn norm_to_physical(nx: i32, ny: i32, screen_w: i32, screen_h: i32) -> (i32, i32) {
    let cx = nx.clamp(0, 1000);
    let cy = ny.clamp(0, 1000);
    let max_x = (screen_w - 1).max(1);
    let max_y = (screen_h - 1).max(1);
    let px = ((cx as f64 / 1000.0) * max_x as f64).round() as i32;
    let py = ((cy as f64 / 1000.0) * max_y as f64).round() as i32;
    (px, py)
}

/// Fast sampled FNV-1a 64-bit hash to detect whether the screen actually changed between steps.
pub fn compute_frame_hash(rgb: &[u8], width: usize, height: usize) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    if rgb.is_empty() || width == 0 || height == 0 {
        return hash;
    }
    let step_x = (width / 32).max(1);
    let step_y = (height / 18).max(1);
    let mut y = 0;
    while y < height {
        let mut x = 0;
        while x < width {
            let idx = (y * width + x) * 3;
            if idx + 2 < rgb.len() {
                // Quantize slightly (>> 3) to ignore 1-bit cursor/subpixel noise
                for &b in &rgb[idx..idx + 3] {
                    hash ^= (b >> 3) as u64;
                    hash = hash.wrapping_mul(0x100000001b3);
                }
            }
            x += step_x;
        }
        y += step_y;
    }
    hash
}

/// Zero-dependency RFC 4648 Base64 encoder for loopback raw RGB frame transport.
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

/// Parses a single key token into its Windows Virtual-Key code.
pub fn key_name_to_vk(token: &str) -> Option<u16> {
    let t = token.trim().to_lowercase();
    if t.len() == 1 {
        let b = t.as_bytes()[0];
        if b.is_ascii_lowercase() {
            return Some((b - b'a' + 0x41) as u16);
        }
        if b.is_ascii_digit() {
            return Some(b as u16);
        }
    }
    match t.as_str() {
        "ctrl" | "control" => Some(0x11),
        "shift" => Some(0x10),
        "alt" | "menu" => Some(0x12),
        "win" | "super" | "meta" => Some(0x5B),
        "enter" | "return" => Some(0x0D),
        "tab" => Some(0x09),
        "esc" | "escape" => Some(0x1B),
        "space" => Some(0x20),
        "backspace" | "bs" => Some(0x08),
        "delete" | "del" => Some(0x2E),
        "home" => Some(0x24),
        "end" => Some(0x23),
        "pageup" | "pgup" => Some(0x21),
        "pagedown" | "pgdn" => Some(0x22),
        "up" => Some(0x26),
        "down" => Some(0x28),
        "left" => Some(0x25),
        "right" => Some(0x27),
        "f1" => Some(0x70),
        "f2" => Some(0x71),
        "f3" => Some(0x72),
        "f4" => Some(0x73),
        "f5" => Some(0x74),
        "f6" => Some(0x75),
        "f7" => Some(0x76),
        "f8" => Some(0x77),
        "f9" => Some(0x78),
        "f10" => Some(0x79),
        "f11" => Some(0x7A),
        "f12" => Some(0x7B),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UiaElement {
    pub id: i32,
    pub role: String,
    pub name: String,
    pub nx: i32,
    pub ny: i32,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct UiaSnapshot {
    #[serde(default)]
    window: String,
    #[serde(default)]
    sensitive: bool,
    #[serde(default)]
    elements: Vec<UiaElement>,
}

struct UiaWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl UiaWorker {
    fn spawn(script_path: &PathBuf) -> Result<Self, String> {
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            &script_path.to_string_lossy(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }

        let mut child = cmd.spawn().map_err(|e| format!("spawn win-uia.ps1 failed: {e}"))?;
        let stdin = child.stdin.take().ok_or("missing uia stdin")?;
        let stdout = child.stdout.take().ok_or("missing uia stdout")?;
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
        })
    }

    fn query(&mut self) -> Result<UiaSnapshot, String> {
        self.stdin
            .write_all(b"snap\n")
            .and_then(|_| self.stdin.flush())
            .map_err(|e| format!("write uia query failed: {e}"))?;
        let mut line = String::new();
        let n = self
            .stdout
            .read_line(&mut line)
            .map_err(|e| format!("read uia response failed: {e}"))?;
        if n == 0 {
            return Err("uia worker closed stdout".into());
        }
        serde_json::from_str::<UiaSnapshot>(line.trim())
            .map_err(|e| format!("parse uia json failed: {e}"))
    }
}

impl Drop for UiaWorker {
    fn drop(&mut self) {
        let _ = self.stdin.write_all(b"exit\n");
        let _ = self.child.kill();
    }
}

fn query_warm_uia(workspace_dir: &PathBuf) -> UiaSnapshot {
    let script = workspace_dir.join("scripts").join("win-uia.ps1");
    if !script.is_file() {
        return UiaSnapshot::default();
    }
    let mut guard = match uia_slot().lock() {
        Ok(g) => g,
        Err(_) => return UiaSnapshot::default(),
    };
    if guard.is_none() {
        if let Ok(w) = UiaWorker::spawn(&script) {
            *guard = Some(w);
        }
    }
    if let Some(worker) = guard.as_mut() {
        if let Ok(snap) = worker.query() {
            return snap;
        }
        // Respawn once if PowerShell worker crashed or exited
        *guard = UiaWorker::spawn(&script).ok();
        if let Some(fresh) = guard.as_mut() {
            if let Ok(snap) = fresh.query() {
                return snap;
            }
        }
    }
    UiaSnapshot::default()
}

// =============================================================================
// Win32 Native GDI Capture & SendInput Driver (Zero External Crates)
// =============================================================================

#[cfg(target_os = "windows")]
mod win32 {
    use super::*;

    pub const INPUT_MOUSE: u32 = 0;
    pub const INPUT_KEYBOARD: u32 = 1;
    pub const MOUSEEVENTF_MOVE: u32 = 0x0001;
    pub const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
    pub const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
    pub const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
    pub const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
    pub const MOUSEEVENTF_WHEEL: u32 = 0x0800;
    pub const MOUSEEVENTF_ABSOLUTE: u32 = 0x8000;
    pub const KEYEVENTF_KEYUP: u32 = 0x0002;
    pub const KEYEVENTF_UNICODE: u32 = 0x0004;
    const SRCCOPY: u32 = 0x00CC0020;
    const DIB_RGB_COLORS: u32 = 0;
    const BI_RGB: u32 = 0;

    #[repr(C)]
    #[derive(Copy, Clone, Debug, Default)]
    pub struct Point {
        pub x: i32,
        pub y: i32,
    }

    #[repr(C)]
    #[derive(Copy, Clone)]
    pub struct MouseInput {
        pub dx: i32,
        pub dy: i32,
        pub mouse_data: u32,
        pub dw_flags: u32,
        pub time: u32,
        pub dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Copy, Clone)]
    pub struct KeybdInput {
        pub w_vk: u16,
        pub w_scan: u16,
        pub dw_flags: u32,
        pub time: u32,
        pub dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Copy, Clone)]
    pub union InputUnion {
        pub mi: MouseInput,
        pub ki: KeybdInput,
    }

    #[repr(C)]
    #[derive(Copy, Clone)]
    pub struct Input {
        pub input_type: u32,
        pub u: InputUnion,
    }

    #[repr(C)]
    struct BitmapInfoHeader {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    struct BitmapInfo {
        bmi_header: BitmapInfoHeader,
        bmi_colors: [u32; 1],
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetDC(hwnd: isize) -> isize;
        fn ReleaseDC(hwnd: isize, hdc: isize) -> i32;
        fn GetSystemMetrics(index: i32) -> i32;
        fn GetCursorPos(lp_point: *mut Point) -> i32;
        fn SendInput(c_inputs: u32, p_inputs: *const Input, cb_size: i32) -> u32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(hdc: isize) -> isize;
        fn DeleteDC(hdc: isize) -> i32;
        fn CreateCompatibleBitmap(hdc: isize, cx: i32, cy: i32) -> isize;
        fn SelectObject(hdc: isize, h: isize) -> isize;
        fn DeleteObject(ho: isize) -> i32;
        fn BitBlt(
            hdc: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: isize,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> i32;
        fn GetDIBits(
            hdc: isize,
            hbm: isize,
            start: u32,
            c_lines: u32,
            lpv_bits: *mut u8,
            lpbmi: *mut BitmapInfo,
            usage: u32,
        ) -> i32;
    }

    pub struct CapturedScreen {
        pub screen_w: i32,
        pub screen_h: i32,
        pub dst_w: usize,
        pub dst_h: usize,
        pub rgb: Vec<u8>,
        pub frame_hash: u64,
    }

    pub fn screen_dimensions() -> (i32, i32) {
        unsafe {
            let w = GetSystemMetrics(0).max(1);
            let h = GetSystemMetrics(1).max(1);
            (w, h)
        }
    }

    pub fn cursor_pos() -> (i32, i32) {
        let mut pt = Point::default();
        unsafe {
            GetCursorPos(&mut pt);
        }
        (pt.x, pt.y)
    }

    /// Captures the primary monitor via Win32 GDI BitBlt and downscales to max 1120px width (~20ms).
    pub fn capture_primary_rgb(max_width: usize) -> Result<CapturedScreen, String> {
        let (screen_w, screen_h) = screen_dimensions();
        let src_w = screen_w as usize;
        let src_h = screen_h as usize;

        let mut bgra = vec![0u8; src_w * src_h * 4];
        unsafe {
            let screen_dc = GetDC(0);
            if screen_dc == 0 {
                return Err("GetDC(0) failed".into());
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc == 0 {
                ReleaseDC(0, screen_dc);
                return Err("CreateCompatibleDC failed".into());
            }
            let hbm = CreateCompatibleBitmap(screen_dc, screen_w, screen_h);
            if hbm == 0 {
                DeleteDC(mem_dc);
                ReleaseDC(0, screen_dc);
                return Err("CreateCompatibleBitmap failed".into());
            }
            let old = SelectObject(mem_dc, hbm);
            let ok_blt = BitBlt(mem_dc, 0, 0, screen_w, screen_h, screen_dc, 0, 0, SRCCOPY);

            let mut bmi = BitmapInfo {
                bmi_header: BitmapInfoHeader {
                    bi_size: std::mem::size_of::<BitmapInfoHeader>() as u32,
                    bi_width: screen_w,
                    bi_height: -screen_h, // Top-down DIB
                    bi_planes: 1,
                    bi_bit_count: 32,
                    bi_compression: BI_RGB,
                    bi_size_image: 0,
                    bi_x_pels_per_meter: 0,
                    bi_y_pels_per_meter: 0,
                    bi_clr_used: 0,
                    bi_clr_important: 0,
                },
                bmi_colors: [0],
            };
            let lines = if ok_blt != 0 {
                GetDIBits(
                    mem_dc,
                    hbm,
                    0,
                    screen_h as u32,
                    bgra.as_mut_ptr(),
                    &mut bmi,
                    DIB_RGB_COLORS,
                )
            } else {
                0
            };

            SelectObject(mem_dc, old);
            DeleteObject(hbm);
            DeleteDC(mem_dc);
            ReleaseDC(0, screen_dc);

            if ok_blt == 0 || lines == 0 {
                return Err("BitBlt/GetDIBits capture failed".into());
            }
        }

        let (dst_w, dst_h) = if src_w > max_width {
            let h = ((src_h as f64 * max_width as f64) / src_w as f64).round().max(1.0) as usize;
            (max_width, h)
        } else {
            (src_w, src_h)
        };

        let mut rgb = Vec::with_capacity(dst_w * dst_h * 3);
        for dy in 0..dst_h {
            let sy = (dy * src_h) / dst_h;
            let row_offset = sy * src_w;
            for dx in 0..dst_w {
                let sx = (dx * src_w) / dst_w;
                let idx = (row_offset + sx) * 4;
                // BGRA -> RGB
                rgb.push(bgra[idx + 2]);
                rgb.push(bgra[idx + 1]);
                rgb.push(bgra[idx]);
            }
        }

        let frame_hash = compute_frame_hash(&rgb, dst_w, dst_h);
        Ok(CapturedScreen {
            screen_w,
            screen_h,
            dst_w,
            dst_h,
            rgb,
            frame_hash,
        })
    }

    fn send_inputs(inputs: &[Input]) {
        if inputs.is_empty() {
            return;
        }
        unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<Input>() as i32,
            );
        }
    }

    pub fn send_mouse_abs(px: i32, py: i32, screen_w: i32, screen_h: i32, flags: u32, mouse_data: u32) {
        let abs_x = ((px.clamp(0, screen_w - 1) as f64 * 65535.0) / (screen_w - 1).max(1) as f64).round() as i32;
        let abs_y = ((py.clamp(0, screen_h - 1) as f64 * 65535.0) / (screen_h - 1).max(1) as f64).round() as i32;
        let inp = Input {
            input_type: INPUT_MOUSE,
            u: InputUnion {
                mi: MouseInput {
                    dx: abs_x,
                    dy: abs_y,
                    mouse_data,
                    dw_flags: flags | MOUSEEVENTF_ABSOLUTE,
                    time: 0,
                    dw_extra_info: 0,
                },
            },
        };
        send_inputs(&[inp]);
    }

    pub fn send_mouse_flags(flags: u32, mouse_data: u32) {
        let inp = Input {
            input_type: INPUT_MOUSE,
            u: InputUnion {
                mi: MouseInput {
                    dx: 0,
                    dy: 0,
                    mouse_data,
                    dw_flags: flags,
                    time: 0,
                    dw_extra_info: 0,
                },
            },
        };
        send_inputs(&[inp]);
    }

    pub fn send_vk(vk: u16, key_up: bool) {
        let inp = Input {
            input_type: INPUT_KEYBOARD,
            u: InputUnion {
                ki: KeybdInput {
                    w_vk: vk,
                    w_scan: 0,
                    dw_flags: if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dw_extra_info: 0,
                },
            },
        };
        send_inputs(&[inp]);
    }

    pub fn type_unicode_text(text: &str) {
        let mut batch = Vec::with_capacity(text.len() * 2);
        for unit in text.encode_utf16() {
            batch.push(Input {
                input_type: INPUT_KEYBOARD,
                u: InputUnion {
                    ki: KeybdInput {
                        w_vk: 0,
                        w_scan: unit,
                        dw_flags: KEYEVENTF_UNICODE,
                        time: 0,
                        dw_extra_info: 0,
                    },
                },
            });
            batch.push(Input {
                input_type: INPUT_KEYBOARD,
                u: InputUnion {
                    ki: KeybdInput {
                        w_vk: 0,
                        w_scan: unit,
                        dw_flags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        time: 0,
                        dw_extra_info: 0,
                    },
                },
            });
        }
        // Send in modest chunks so applications process keystrokes cleanly
        for chunk in batch.chunks(32) {
            if SKYDIVE_ABORT.load(Ordering::Relaxed) {
                break;
            }
            send_inputs(chunk);
            std::thread::sleep(Duration::from_millis(8));
        }
    }

    pub fn press_hotkey_combo(combo: &str) -> Result<(), String> {
        let mut vks = Vec::new();
        for part in combo.split('+') {
            if let Some(vk) = key_name_to_vk(part) {
                vks.push(vk);
            }
        }
        if vks.is_empty() {
            return Err(format!("unrecognized hotkey combo: {combo}"));
        }
        for &vk in &vks {
            send_vk(vk, false);
            std::thread::sleep(Duration::from_millis(15));
        }
        for &vk in vks.iter().rev() {
            send_vk(vk, true);
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(())
    }

    pub fn release_stuck_modifiers() {
        for vk in [0x11u16, 0x10u16, 0x12u16, 0x5Bu16] {
            send_vk(vk, true);
        }
        send_mouse_flags(MOUSEEVENTF_LEFTUP, 0);
    }
}

pub fn release_stuck_modifiers() {
    #[cfg(target_os = "windows")]
    win32::release_stuck_modifiers();
}

pub fn trigger_abort(app: &AppHandle, reason: &str) {
    SKYDIVE_ABORT.store(true, Ordering::SeqCst);
    release_stuck_modifiers();
    if let Ok(mut guard) = confirm_slot().lock() {
        if let Some(tx) = guard.take() {
            let _ = tx.send(false);
        }
    }
    hide_stopbar(app);
    emit_cursor(app, false, 500, 500, "hidden", "", 0, 0);
    let _ = app.emit(
        "piniance-skydive-status",
        serde_json::json!({
            "running": false,
            "state": "aborted",
            "message": reason,
        }),
    );
}

pub fn resolve_confirm(approve: bool) -> bool {
    if let Ok(mut guard) = confirm_slot().lock() {
        if let Some(tx) = guard.take() {
            let _ = tx.send(approve);
            return true;
        }
    }
    false
}

fn emit_cursor(
    app: &AppHandle,
    visible: bool,
    nx: i32,
    ny: i32,
    state: &str,
    label: &str,
    step: usize,
    max_steps: usize,
) {
    let _ = app.emit(
        "piniance-skydive-cursor",
        serde_json::json!({
            "visible": visible,
            "nx": nx.clamp(0, 1000),
            "ny": ny.clamp(0, 1000),
            "state": state,
            "label": label,
            "step": step,
            "max_steps": max_steps,
        }),
    );
}

fn ensure_overlay_visible(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.set_ignore_cursor_events(true);
        let _ = win.set_focusable(false);
        let _ = win.show();
        let _ = win.set_ignore_cursor_events(true);
    }
}

pub fn show_stopbar(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("stopbar") {
        if let Ok(Some(monitor)) = win.primary_monitor() {
            let pos = monitor.position();
            let size = monitor.size();
            let bar_w = win.outer_size().map(|s| s.width as i32).unwrap_or(360);
            let target_x = pos.x + ((size.width as i32 - bar_w) / 2).max(0);
            let target_y = pos.y + 12;
            let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
        }
        let _ = win.set_ignore_cursor_events(false);
        let _ = win.show();
    }
}

pub fn hide_stopbar(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("stopbar") {
        let _ = win.hide();
    }
}

/// Zero-dependency valid RGB PNG encoder (stored DEFLATE blocks) used when writing local frame.png for agy.exe Pro fallback.
pub fn encode_rgb_png(rgb: &[u8], width: usize, height: usize) -> Vec<u8> {
    fn crc32(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn push_chunk(out: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let start = out.len();
        out.extend_from_slice(tag);
        out.extend_from_slice(data);
        let crc = crc32(&out[start..]);
        out.extend_from_slice(&crc.to_be_bytes());
    }

    let row_bytes = width * 3;
    let mut raw = Vec::with_capacity(height * (1 + row_bytes));
    for y in 0..height {
        raw.push(0); // PNG filter None
        let off = y * row_bytes;
        let end = (off + row_bytes).min(rgb.len());
        raw.extend_from_slice(&rgb[off..end]);
    }

    // Zlib stream using uncompressed stored DEFLATE blocks (max 65535 bytes/block)
    let mut zlib = Vec::with_capacity(raw.len() + (raw.len() / 65535 + 1) * 5 + 6);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut pos = 0usize;
    while pos < raw.len() {
        let chunk_len = (raw.len() - pos).min(65535);
        let is_final = if pos + chunk_len >= raw.len() { 1u8 } else { 0u8 };
        zlib.push(is_final);
        let len_u16 = chunk_len as u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&(!len_u16).to_le_bytes());
        zlib.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len;
    }
    // Adler-32 checksum
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &b in &raw {
        s1 = (s1 + b as u32) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    let adler = (s2 << 16) | s1;
    zlib.extend_from_slice(&adler.to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&(width as u32).to_be_bytes());
    ihdr.extend_from_slice(&(height as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB
    push_chunk(&mut png, b"IHDR", &ihdr);
    push_chunk(&mut png, b"IDAT", &zlib);
    push_chunk(&mut png, b"IEND", &[]);
    png
}

/// Parses `agy.exe --output-format json --json-schema` stdout into (PlannerDecision, conversation_id).
pub fn parse_agy_skydive_output(stdout: &str) -> Result<(PlannerDecision, Option<String>), String> {
    let parsed: serde_json::Value =
        serde_json::from_str(stdout.trim()).map_err(|e| format!("parse agy json envelope: {e}"))?;
    let conv_id = parsed
        .get("conversation_id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    if let Some(structured) = parsed.get("structured_output") {
        if structured.is_object() {
            let dec: PlannerDecision = serde_json::from_value(structured.clone())
                .map_err(|e| format!("parse agy structured_output: {e}"))?;
            return Ok((dec, conv_id));
        }
    }
    if let Some(resp_str) = parsed.get("response").and_then(|v| v.as_str()) {
        let clean = resp_str
            .trim()
            .trim_start_matches("```json")
            .trim_start_matches("```")
            .trim_end_matches("```")
            .trim();
        let dec: PlannerDecision =
            serde_json::from_str(clean).map_err(|e| format!("parse agy response text: {e}"))?;
        return Ok((dec, conv_id));
    }
    Err("agy output contained neither structured_output nor response JSON".into())
}

fn skydive_json_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["click", "double_click", "right_click", "drag", "type", "hotkey", "scroll", "wait", "ask_confirm", "done", "abort"]
            },
            "planned_action": { "type": "string" },
            "x": { "type": "integer" },
            "y": { "type": "integer" },
            "x2": { "type": "integer" },
            "y2": { "type": "integer" },
            "text": { "type": "string" },
            "scroll_delta": { "type": "integer" },
            "thought": { "type": "string" },
            "confirm_reason": { "type": "string" },
            "summary": { "type": "string" }
        },
        "required": ["action", "thought", "x", "y"]
    })
}

fn plan_via_agy_pro(
    agy_bin: &Path,
    rgb: &[u8],
    dst_w: usize,
    dst_h: usize,
    resume_conv: Option<&str>,
    goal: &str,
    step: usize,
    budget: usize,
    active_window: &str,
    screen_changed: bool,
    uia: &UiaSnapshot,
    history: &[HistoryEntry],
) -> Result<(PlannerDecision, Option<String>), String> {
    let tmp_dir = std::env::temp_dir().join("piniance-skydive-agy");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("create temp dir: {e}"))?;
    let frame_path = tmp_dir.join("frame.png");
    let schema_path = tmp_dir.join("skydive-schema.json");

    let png_bytes = encode_rgb_png(rgb, dst_w, dst_h);
    std::fs::write(&frame_path, png_bytes).map_err(|e| format!("write frame.png: {e}"))?;
    if !schema_path.is_file() {
        let schema_str = serde_json::to_string(&skydive_json_schema()).unwrap_or_default();
        std::fs::write(&schema_path, schema_str).map_err(|e| format!("write schema: {e}"))?;
    }

    let uia_json = serde_json::to_string(&uia.elements).unwrap_or_else(|_| "[]".into());
    let hist_json = serde_json::to_string(history).unwrap_or_else(|_| "[]".into());

    let prompt = format!(
        "Read the screenshot at {} using read_file and plan the SINGLE NEXT Windows GUI action for goal: \"{}\". \
         Normalized coords 0..1000. Prefer UIA nx/ny when available. Never click PiNiance HUD or top-center Stop bar. \
         Return action=\"ask_confirm\" before payment/delete/send/password. \
         Step {}/{} | ActiveWindow=\"{}\" | ScreenChanged={} | History={} | UIA={}",
        frame_path.display(),
        goal,
        step,
        budget,
        active_window,
        screen_changed,
        hist_json,
        uia_json
    );

    let mut cmd = Command::new(agy_bin);
    cmd.args([
        "--print",
        &prompt,
        "--model",
        "gemini-helium-low",
        "--effort",
        "low",
        "--mode",
        "auto",
        "--disable-slash-commands",
        "--add-dir",
        &tmp_dir.to_string_lossy(),
        "--output-format",
        "json",
        "--json-schema",
        &schema_path.to_string_lossy(),
        "--print-timeout",
        "60s",
    ]);
    if let Some(cid) = resume_conv {
        if !cid.trim().is_empty() {
            cmd.args(["--resume", cid]);
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let out = cmd.output().map_err(|e| format!("spawn agy.exe failed: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        return Err(format!("agy Pro planner failed: {}", stderr.trim()));
    }
    parse_agy_skydive_output(&stdout)
}

#[cfg(target_os = "windows")]
fn smooth_move_with_override_check(
    app: &AppHandle,
    target_nx: i32,
    target_ny: i32,
    screen_w: i32,
    screen_h: i32,
    label: &str,
    step: usize,
    max_steps: usize,
    state: &str,
) -> Result<(i32, i32), String> {
    let (start_x, start_y) = win32::cursor_pos();
    let (end_x, end_y) = norm_to_physical(target_nx, target_ny, screen_w, screen_h);

    const FRAMES: usize = 12;
    for i in 1..=FRAMES {
        // Explicit Stop Bar button or Double-Esc halts immediately; nudging the mouse no longer cancels!
        if SKYDIVE_ABORT.load(Ordering::Relaxed) {
            return Err("SkyDive dihentikan oleh Bos.".into());
        }
        let t = i as f64 / FRAMES as f64;
        let ease = 1.0 - (1.0 - t).powi(3);
        let ix = (start_x as f64 + (end_x - start_x) as f64 * ease).round() as i32;
        let iy = (start_y as f64 + (end_y - start_y) as f64 * ease).round() as i32;

        win32::send_mouse_abs(ix, iy, screen_w, screen_h, win32::MOUSEEVENTF_MOVE, 0);

        let cur_nx = ((ix as f64 / screen_w.max(1) as f64) * 1000.0).round() as i32;
        let cur_ny = ((iy as f64 / screen_h.max(1) as f64) * 1000.0).round() as i32;
        emit_cursor(app, true, cur_nx, cur_ny, state, label, step, max_steps);
        std::thread::sleep(Duration::from_millis(14));
    }
    Ok((end_x, end_y))
}

#[derive(Debug, Clone, Serialize)]
struct HistoryEntry {
    step: usize,
    action: String,
    thought: String,
    x: i32,
    y: i32,
    text: String,
    result: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlannerDecision {
    action: String,
    #[serde(default)]
    planned_action: String,
    #[serde(default)]
    x: i32,
    #[serde(default)]
    y: i32,
    #[serde(default)]
    x2: i32,
    #[serde(default)]
    y2: i32,
    #[serde(default)]
    text: String,
    #[serde(default)]
    scroll_delta: i32,
    #[serde(default)]
    thought: String,
    #[serde(default)]
    confirm_reason: String,
    #[serde(default)]
    summary: String,
}

/// Executes one atomic action on Windows via Win32 SendInput with live Sakura Pink cursor feedback.
#[cfg(target_os = "windows")]
fn execute_atomic_action(
    app: &AppHandle,
    action: &str,
    dec: &PlannerDecision,
    screen_w: i32,
    screen_h: i32,
    step: usize,
    max_steps: usize,
) -> Result<String, String> {
    match action {
        "click" => {
            smooth_move_with_override_check(app, dec.x, dec.y, screen_w, screen_h, &dec.thought, step, max_steps, "moving")?;
            emit_cursor(app, true, dec.x, dec.y, "clicking", &dec.thought, step, max_steps);
            win32::send_mouse_flags(win32::MOUSEEVENTF_LEFTDOWN | win32::MOUSEEVENTF_LEFTUP, 0);
            std::thread::sleep(Duration::from_millis(120));
            Ok(format!("clicked ({},{})", dec.x, dec.y))
        }
        "double_click" => {
            smooth_move_with_override_check(app, dec.x, dec.y, screen_w, screen_h, &dec.thought, step, max_steps, "moving")?;
            emit_cursor(app, true, dec.x, dec.y, "clicking", &dec.thought, step, max_steps);
            win32::send_mouse_flags(win32::MOUSEEVENTF_LEFTDOWN | win32::MOUSEEVENTF_LEFTUP, 0);
            std::thread::sleep(Duration::from_millis(65));
            win32::send_mouse_flags(win32::MOUSEEVENTF_LEFTDOWN | win32::MOUSEEVENTF_LEFTUP, 0);
            std::thread::sleep(Duration::from_millis(120));
            Ok(format!("double_clicked ({},{})", dec.x, dec.y))
        }
        "right_click" => {
            smooth_move_with_override_check(app, dec.x, dec.y, screen_w, screen_h, &dec.thought, step, max_steps, "moving")?;
            emit_cursor(app, true, dec.x, dec.y, "clicking", &dec.thought, step, max_steps);
            win32::send_mouse_flags(win32::MOUSEEVENTF_RIGHTDOWN | win32::MOUSEEVENTF_RIGHTUP, 0);
            std::thread::sleep(Duration::from_millis(120));
            Ok(format!("right_clicked ({},{})", dec.x, dec.y))
        }
        "drag" => {
            smooth_move_with_override_check(app, dec.x, dec.y, screen_w, screen_h, &dec.thought, step, max_steps, "moving")?;
            win32::send_mouse_flags(win32::MOUSEEVENTF_LEFTDOWN, 0);
            std::thread::sleep(Duration::from_millis(60));
            let res = smooth_move_with_override_check(
                app, dec.x2, dec.y2, screen_w, screen_h, &dec.thought, step, max_steps, "clicking",
            );
            win32::send_mouse_flags(win32::MOUSEEVENTF_LEFTUP, 0);
            res?;
            Ok(format!("dragged ({},{})->({},{})", dec.x, dec.y, dec.x2, dec.y2))
        }
        "scroll" => {
            smooth_move_with_override_check(app, dec.x, dec.y, screen_w, screen_h, &dec.thought, step, max_steps, "moving")?;
            let delta = if dec.scroll_delta == 0 { -360 } else { dec.scroll_delta };
            win32::send_mouse_flags(win32::MOUSEEVENTF_WHEEL, delta as u32);
            std::thread::sleep(Duration::from_millis(140));
            Ok(format!("scrolled {}", delta))
        }
        "type" => {
            emit_cursor(app, true, dec.x, dec.y, "typing", &dec.thought, step, max_steps);
            win32::type_unicode_text(&dec.text);
            std::thread::sleep(Duration::from_millis(100));
            Ok(format!("typed {} chars", dec.text.chars().count()))
        }
        "hotkey" => {
            emit_cursor(app, true, dec.x, dec.y, "typing", &dec.thought, step, max_steps);
            win32::press_hotkey_combo(&dec.text)?;
            std::thread::sleep(Duration::from_millis(140));
            Ok(format!("hotkey {}", dec.text))
        }
        "wait" => {
            emit_cursor(app, true, dec.x, dec.y, "thinking", &dec.thought, step, max_steps);
            std::thread::sleep(Duration::from_millis(900));
            Ok("waited 900ms".into())
        }
        other => Err(format!("unsupported action: {other}")),
    }
}

/// Starts an asynchronous SkyDive GUI automation loop on Windows (runs until done/stopped, internal circuit breaker 35 steps).
pub fn spawn_skydive_run(
    app: AppHandle,
    goal: String,
    max_steps: usize,
    brain_url: String,
    api_secret: String,
    workspace_dir: PathBuf,
    agy_bin: Option<PathBuf>,
) -> Result<serde_json::Value, String> {
    if !SKYDIVE_ENABLED.load(Ordering::Relaxed) {
        return Err("SkyDive Engine sedang dimatikan di Control Center.".into());
    }
    if SKYDIVE_RUNNING.swap(true, Ordering::SeqCst) {
        return Err("SkyDive sedang menjalankan tugas lain. Klik STOP atau tekan Esc 2x dulu.".into());
    }
    SKYDIVE_ABORT.store(false, Ordering::SeqCst);

    let budget = max_steps.clamp(1, 35);
    let goal_owned = goal.trim().to_string();

    tauri::async_runtime::spawn(async move {
        let mut ok = false;
        let mut summary = String::new();
        let mut steps_done = 0usize;
        let mut history: Vec<HistoryEntry> = Vec::new();
        let mut prev_hash: u64 = 0;
        let mut last_sig = String::new();
        let mut repeat_count = 0usize;
        let mut use_agy_pro = SKYDIVE_PLANNER_MODE.load(Ordering::Relaxed) == PLANNER_AGY_PRO;
        let mut agy_conv_id: Option<String> = None;

        ensure_overlay_visible(&app);
        show_stopbar(&app);
        let _ = app.emit(
            "piniance-skydive-status",
            serde_json::json!({
                "running": true,
                "state": "running",
                "goal": goal_owned,
                "step": 0,
                "max_steps": budget,
                "message": format!("SkyDive aktif: {goal_owned}"),
            }),
        );

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(40))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let step_endpoint = format!("{}/api/skydive/step", brain_url.trim_end_matches('/'));

        for step in 1..=budget {
            if SKYDIVE_ABORT.load(Ordering::Relaxed) {
                summary = "SkyDive dihentikan oleh Bos.".into();
                break;
            }
            steps_done = step;

            emit_cursor(&app, false, 500, 500, "thinking", "", step, budget);
            tokio::time::sleep(Duration::from_millis(60)).await;

            // 1. Capture screen + warm Windows UIA in blocking pool
            let ws_clone = workspace_dir.clone();
            let capture_res = tauri::async_runtime::spawn_blocking(move || {
                #[cfg(target_os = "windows")]
                {
                    let screen = win32::capture_primary_rgb(1120)?;
                    let uia = query_warm_uia(&ws_clone);
                    let rgb_b64 = encode_base64(&screen.rgb);
                    Ok::<_, String>((screen.screen_w, screen.screen_h, screen.dst_w, screen.dst_h, screen.frame_hash, screen.rgb, rgb_b64, uia))
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = ws_clone;
                    Err::<(i32, i32, usize, usize, u64, Vec<u8>, String, UiaSnapshot), String>("SkyDive requires Windows".into())
                }
            })
            .await;

            let (screen_w, screen_h, dst_w, dst_h, frame_hash, rgb_raw, rgb_b64, uia) = match capture_res {
                Ok(Ok(data)) => data,
                Ok(Err(e)) => {
                    summary = format!("Gagal menangkap layar: {e}");
                    break;
                }
                Err(e) => {
                    summary = format!("Worker layar gagal: {e}");
                    break;
                }
            };

            if uia.sensitive {
                summary = "SkyDive dihentikan otomatis karena mendeteksi jendela password atau keamanan sistem.".into();
                break;
            }

            let screen_changed = step == 1 || frame_hash != prev_hash;
            prev_hash = frame_hash;

            let engine_label = if use_agy_pro { "Antigravity Pro" } else { "Fast Vision" };
            emit_cursor(
                &app,
                true,
                500,
                500,
                "thinking",
                &format!("Analisa layar #{step} ({engine_label})..."),
                step,
                budget,
            );
            let _ = app.emit(
                "piniance-skydive-status",
                serde_json::json!({
                    "running": true,
                    "state": "thinking",
                    "goal": goal_owned,
                    "step": step,
                    "max_steps": budget,
                    "message": format!("Langkah #{step} ({engine_label}): {}", uia.window),
                }),
            );

            // 2. Plan next step via Fast Brain Multi-Model Cascade OR Antigravity Pro (agy.exe) fallback!
            let mut decision_opt: Option<PlannerDecision> = None;

            if !use_agy_pro {
                let payload = serde_json::json!({
                    "goal": goal_owned,
                    "step": step,
                    "max_steps": budget,
                    "active_window": uia.window,
                    "sensitive_window": uia.sensitive,
                    "screen_changed": screen_changed,
                    "uia_elements": uia.elements,
                    "history": history,
                    "raw_rgb_base64": rgb_b64,
                    "image_width": dst_w,
                    "image_height": dst_h,
                });

                match client
                    .post(&step_endpoint)
                    .header("Content-Type", "application/json")
                    .header("X-PiNiance-Secret", &api_secret)
                    .json(&payload)
                    .send()
                    .await
                {
                    Ok(r) if r.status().is_success() => match r.json::<PlannerDecision>().await {
                        Ok(d) => decision_opt = Some(d),
                        Err(e) => {
                            summary = format!("Gagal parse keputusan SkyDive: {e}");
                            break;
                        }
                    },
                    Ok(r) if r.status().as_u16() == 429 && agy_bin.is_some() => {
                        // Seamless auto-failover to Bos's Google AI Pro Antigravity CLI quota!
                        use_agy_pro = true;
                        let _ = app.emit(
                            "piniance-overlay-log",
                            serde_json::json!({
                                "tag": "SKYDIVE_PRO",
                                "detail": "Kuota AI Studio penuh (429) -> beralih otomatis ke Antigravity Pro (agy.exe)!",
                            }),
                        );
                        let _ = app.emit(
                            "piniance-skydive-status",
                            serde_json::json!({
                                "running": true,
                                "state": "thinking",
                                "goal": goal_owned,
                                "step": step,
                                "max_steps": budget,
                                "message": "Beralih ke kuota Antigravity Pro (agy.exe)...",
                            }),
                        );
                    }
                    Ok(r) => {
                        let st = r.status();
                        let body = r.text().await.unwrap_or_default();
                        summary = format!("Brain SkyDive HTTP {st}: {body}");
                        break;
                    }
                    Err(e) => {
                        summary = format!("Brain SkyDive tidak terjangkau: {e}");
                        break;
                    }
                }
            }

            if decision_opt.is_none() && use_agy_pro {
                if let Some(ref agy_path) = agy_bin {
                    let agy_p = agy_path.clone();
                    let rgb_c = rgb_raw.clone();
                    let conv_c = agy_conv_id.clone();
                    let goal_c = goal_owned.clone();
                    let win_c = uia.window.clone();
                    let uia_c = uia.clone();
                    let hist_c = history.clone();

                    let agy_res = tauri::async_runtime::spawn_blocking(move || {
                        plan_via_agy_pro(
                            &agy_p,
                            &rgb_c,
                            dst_w,
                            dst_h,
                            conv_c.as_deref(),
                            &goal_c,
                            step,
                            budget,
                            &win_c,
                            screen_changed,
                            &uia_c,
                            &hist_c,
                        )
                    })
                    .await;

                    match agy_res {
                        Ok(Ok((d, cid))) => {
                            if cid.is_some() {
                                agy_conv_id = cid;
                            }
                            decision_opt = Some(d);
                        }
                        Ok(Err(e)) => {
                            summary = format!("Antigravity Pro SkyDive gagal: {e}");
                            break;
                        }
                        Err(e) => {
                            summary = format!("Worker Antigravity Pro gagal: {e}");
                            break;
                        }
                    }
                } else {
                    summary = "Kuota AI Studio habis dan agy.exe belum ditemukan di laptop.".into();
                    break;
                }
            }

            if SKYDIVE_ABORT.load(Ordering::Relaxed) {
                summary = "SkyDive dihentikan oleh Bos.".into();
                break;
            }

            let decision = match decision_opt {
                Some(d) => d,
                None => {
                    summary = "Planner tidak mengembalikan langkah valid.".into();
                    break;
                }
            };

            let _ = app.emit(
                "piniance-overlay-log",
                serde_json::json!({
                    "tag": "SKYDIVE",
                    "detail": format!("Step #{step} [{}]: {}", decision.action, decision.thought),
                }),
            );
            let _ = app.emit(
                "piniance-skydive-status",
                serde_json::json!({
                    "running": true,
                    "state": decision.action,
                    "goal": goal_owned,
                    "step": step,
                    "max_steps": budget,
                    "message": decision.thought,
                }),
            );

            if decision.action == "done" {
                ok = true;
                summary = if decision.summary.trim().is_empty() {
                    format!("Selesai: {}", decision.thought)
                } else {
                    decision.summary.clone()
                };
                break;
            }
            if decision.action == "abort" {
                summary = if decision.summary.trim().is_empty() {
                    decision.thought.clone()
                } else {
                    decision.summary.clone()
                };
                break;
            }

            // Stall protection: abort if repeating identical action 3 times without screen change
            let sig = format!("{}:{}:{}:{}", decision.action, decision.x / 12, decision.y / 12, decision.text);
            if !screen_changed && sig == last_sig {
                repeat_count += 1;
                if repeat_count >= 3 {
                    summary = "SkyDive berhenti otomatis karena layar tidak berubah setelah 3x percobaan (mungkin jendela Admin/UAC atau elemen tidak merespons).".into();
                    break;
                }
            } else {
                repeat_count = 0;
            }
            last_sig = sig;

            // 3. Risky Action Confirmation Gate (pause cleanly & wait for Bos via Voice or Control Center)
            let mut action_to_run = decision.action.clone();
            if decision.action == "ask_confirm" {
                emit_cursor(
                    &app,
                    true,
                    decision.x,
                    decision.y,
                    "confirm",
                    &format!("Konfirmasi: {}", decision.thought),
                    step,
                    budget,
                );
                let reason = if decision.confirm_reason.trim().is_empty() {
                    format!("Izinkan SkyDive menjalankan: {}?", decision.thought)
                } else {
                    format!("{} ({})", decision.confirm_reason, decision.thought)
                };
                let (tx, mut rx) = tokio::sync::oneshot::channel::<bool>();
                if let Ok(mut guard) = confirm_slot().lock() {
                    *guard = Some(tx);
                }
                let _ = app.emit(
                    "piniance-confirm-request",
                    serde_json::json!({
                        "kind": "skydive",
                        "label": reason,
                        "payload": decision.thought,
                    }),
                );
                let _ = app.emit(
                    "piniance-skydive-status",
                    serde_json::json!({
                        "running": true,
                        "state": "confirm_gate",
                        "goal": goal_owned,
                        "step": step,
                        "max_steps": budget,
                        "message": reason,
                    }),
                );

                let deadline = Instant::now() + Duration::from_secs(45);
                let mut approved = false;
                loop {
                    if SKYDIVE_ABORT.load(Ordering::Relaxed) || Instant::now() >= deadline {
                        break;
                    }
                    match rx.try_recv() {
                        Ok(val) => {
                            approved = val;
                            break;
                        }
                        Err(tokio::sync::oneshot::error::TryRecvError::Closed) => break,
                        Err(tokio::sync::oneshot::error::TryRecvError::Empty) => {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }
                }
                if let Ok(mut guard) = confirm_slot().lock() {
                    let _ = guard.take();
                }
                let _ = app.emit("piniance-confirm-request", serde_json::Value::Null);

                if !approved {
                    summary = format!("Aksi sensitif SkyDive dibatalkan: {}", decision.thought);
                    break;
                }
                action_to_run = if decision.planned_action.trim().is_empty() {
                    "click".to_string()
                } else {
                    decision.planned_action.clone()
                };
            }

            // 4. Execute single atomic GUI action with smooth Sakura Pink cursor + human override check
            let app_for_act = app.clone();
            let dec_clone = decision.clone();
            let act_owned = action_to_run.clone();
            let act_res = tauri::async_runtime::spawn_blocking(move || {
                #[cfg(target_os = "windows")]
                {
                    execute_atomic_action(&app_for_act, &act_owned, &dec_clone, screen_w, screen_h, step, budget)
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = (app_for_act, act_owned, dec_clone, screen_w, screen_h, step, budget);
                    Err::<String, String>("SkyDive requires Windows".into())
                }
            })
            .await;

            match act_res {
                Ok(Ok(res_str)) => {
                    history.push(HistoryEntry {
                        step,
                        action: action_to_run,
                        thought: decision.thought.clone(),
                        x: decision.x,
                        y: decision.y,
                        text: decision.text.clone(),
                        result: res_str,
                    });
                }
                Ok(Err(e)) => {
                    summary = e;
                    break;
                }
                Err(e) => {
                    summary = format!("Aksi input terhenti: {e}");
                    break;
                }
            }

            // Wait briefly for target app UI animation/navigation to settle before next capture
            tokio::time::sleep(Duration::from_millis(450)).await;
        }

        if summary.is_empty() {
            summary = format!("Batas maksimal {budget} langkah tercapai sebelum tugas selesai sepenuhnya.");
        }

        release_stuck_modifiers();
        SKYDIVE_RUNNING.store(false, Ordering::SeqCst);
        hide_stopbar(&app);
        emit_cursor(&app, false, 500, 500, "hidden", "", steps_done, budget);

        let _ = app.emit(
            "piniance-skydive-status",
            serde_json::json!({
                "running": false,
                "state": if ok { "done" } else { "aborted" },
                "goal": goal_owned,
                "step": steps_done,
                "max_steps": budget,
                "ok": ok,
                "summary": summary,
            }),
        );

        let _ = app.emit(
            "piniance-skydive-result",
            serde_json::json!({
                "ok": ok,
                "goal": goal_owned,
                "steps": steps_done,
                "summary": summary,
            }),
        );

        // Report completion to Go Brain -> Supabase Audit Log + PWA Toast + Telegram!
        let report_url = format!("{}/api/skydive/report", brain_url.trim_end_matches('/'));
        let _ = client
            .post(&report_url)
            .header("Content-Type", "application/json")
            .header("X-PiNiance-Secret", &api_secret)
            .json(&serde_json::json!({
                "goal": goal_owned,
                "ok": ok,
                "steps": steps_done,
                "summary": summary,
            }))
            .send()
            .await;

        // Silent Hermes-Lite Reflection trigger after SkyDive finishes
        let reflect_url = format!("{}/api/memory/reflect", brain_url.trim_end_matches('/'));
        let _ = client
            .post(&reflect_url)
            .header("Content-Type", "application/json")
            .header("X-PiNiance-Secret", &api_secret)
            .json(&serde_json::json!({
                "transcript": [
                    format!("SkyDive Goal: {goal_owned}"),
                    format!("SkyDive Outcome ({steps_done} steps, ok={ok}): {summary}")
                ],
                "force": false
            }))
            .send()
            .await;
    });

    Ok(serde_json::json!({
        "ok": true,
        "status": "started",
        "goal": goal,
        "max_steps": budget,
        "message": "SkyDive Engine aktif dengan bingkai Sakura Pink. Klik tombol STOP di atas layar atau tekan Esc 2x kapan aja untuk berhenti, Bos."
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_double_esc_kill_switch() {
        let mut st = DoubleEscState::default();
        assert!(!check_double_esc(true, 1000, &mut st));
        assert!(!check_double_esc(true, 1050, &mut st)); // still held, not a 2nd press
        assert!(!check_double_esc(false, 1100, &mut st));
        assert!(check_double_esc(true, 1600, &mut st)); // 2nd press within 600ms -> KILL!
        assert!(!check_double_esc(false, 1700, &mut st));
        // Slow presses (>1000ms apart) must NOT fire kill switch
        assert!(!check_double_esc(true, 3000, &mut st));
        assert!(!check_double_esc(false, 3100, &mut st));
        assert!(!check_double_esc(true, 4500, &mut st));
    }

    #[test]
    fn test_human_mouse_preemption() {
        assert!(!has_human_override(500, 500, 510, 495, 42));
        assert!(has_human_override(500, 500, 550, 500, 42));
        assert!(has_human_override(500, 500, 500, 440, 42));
    }

    #[test]
    fn test_norm_to_physical_and_clamp() {
        assert_eq!(norm_to_physical(0, 0, 1920, 1080), (0, 0));
        assert_eq!(norm_to_physical(1000, 1000, 1920, 1080), (1919, 1079));
        assert_eq!(norm_to_physical(500, 500, 1920, 1080), (960, 540));
        assert_eq!(norm_to_physical(-50, 1500, 1920, 1080), (0, 1079));
    }

    #[test]
    fn test_base64_and_frame_hash() {
        assert_eq!(encode_base64(b"PiNiance"), "UGlOaWFuY2U=");
        assert_eq!(encode_base64(b"a"), "YQ==");
        assert_eq!(encode_base64(b"ab"), "YWI=");
        let f1 = vec![10u8; 64 * 36 * 3];
        let mut f2 = f1.clone();
        f2[120] = 240;
        assert_eq!(compute_frame_hash(&f1, 64, 36), compute_frame_hash(&f1, 64, 36));
        assert_ne!(compute_frame_hash(&f1, 64, 36), compute_frame_hash(&f2, 64, 36));
    }

    #[test]
    fn test_hotkey_vk_parser() {
        assert_eq!(key_name_to_vk("ctrl"), Some(0x11));
        assert_eq!(key_name_to_vk("s"), Some(0x53));
        assert_eq!(key_name_to_vk("enter"), Some(0x0D));
        assert_eq!(key_name_to_vk("f5"), Some(0x74));
        assert_eq!(key_name_to_vk("nonexistent"), None);
    }

    #[cfg(all(target_os = "windows", target_pointer_width = "64"))]
    #[test]
    fn test_win32_input_struct_abi_size() {
        assert_eq!(std::mem::size_of::<win32::Input>(), 40);
    }

    #[test]
    fn test_encode_rgb_png_and_parse_agy_output() {
        let rgb = vec![238u8, 107, 152, 62, 180, 212, 20, 24, 32, 255, 255, 255];
        let png = encode_rgb_png(&rgb, 2, 2);
        assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        assert_eq!(&png[12..16], b"IHDR");

        let sample = r#"{"conversation_id":"conv-123","status":"SUCCESS","structured_output":{"action":"click","thought":"Klik tombol Export","x":910,"y":60}}"#;
        let (dec, cid) = parse_agy_skydive_output(sample).expect("parse agy json");
        assert_eq!(cid.as_deref(), Some("conv-123"));
        assert_eq!(dec.action, "click");
        assert_eq!(dec.x, 910);
        assert_eq!(dec.y, 60);
    }
}
