# Product Requirement Document (PRD v8): PiNiance (Pecut Piti)

## 1. Product Overview
**PiNiance** (codename: **Pecut Piti**) is a personal, single-user, **Rp0-operational** proactive AI companion combining a Golang Cloud Brain (`backend/`), a Soft Minimalist Responsive Vite + React PWA (`frontend/`), a Multi-Window Tauri v2 Windows Desktop Suite (`desktop/`), local Google Antigravity (`agy` CLI) delegation, a native **PiNiance SkyDive Engine** (hybrid Windows UIA + multi-model Vision cascade with Antigravity Pro fallback + Sakura Pink screen frame + clickable floating `STOP` bar), and a **Hermes-Lite Self-Learning Memory & Playbook Skills** engine (2-tier Core + Unlimited FTS Archive in Supabase, inspectable `skills/*.md`, and silent background reflection).

*(Parked for later phases: Twilio Voice PSTN + WhatsApp `whatsmeow` + 24/7 VPS -> Phase 4A; Wake-on-LAN -> Phase 4B.)*

---

## 2. System Architecture (Decoupled)

1. **PiNiance Brain (`backend/` - Golang 1.24, default local port `8090`):**
   - Pure Golang REST API + WebSocket server backed by **Supabase PostgreSQL** (`bigint identity` PKs, partial indexes, RLS enabled).
   - Serves the compiled static Frontend PWA (`frontend/dist`) directly on `http://localhost:8090` for daily-driver single-process ergonomics (while preserving Vite dev server `:5173` for UI development).
   - Manages Google OAuth2 watchers (**3-Layer Natural Calendar Intelligence** & Gmail primary triage), 3-tier Telegram Bot escalation notifications, Antigravity completion reporting (`POST /api/antigravity/report`), adaptive reply drafting (mandatory send confirmation), persisted **voice & persona settings** (`voice_name`, `persona_prompt`), and **Gemini Live (`gemini-live-1`, `v1beta`)** ephemeral `auth_tokens` minting.
2. **PiNiance Mobile-First PWA (`frontend/` - Vite + React 19 + TypeScript + Tailwind v4):**
   - **Soft Minimalist Rounded UI:** Unified `rounded-3xl` / `rounded-2xl` / pill geometry, calm dark & light palettes, zero debug/test clutter.
   - **Body-as-Hold-to-Talk Stage:** On mobile and desktop, **pressing & holding PiNiance's `RadenianceRig` body** acts directly as the tactile Hold-to-Talk control (soft squish-bounce, Sakura Pink `#EE6B98` -> Sky Cyan `#3EB4D4` breathing aura, Web Audio ping feedback, plus `Space` hold and 1-click **Hands-Free Live** toggle).
   - **Audio Notification Chimes:** Synthesized Web Audio notification chimes + floating top toast banners whenever an escalation alert or Antigravity completion report arrives over WebSocket.
   - **Voice & Persona Studio (in Settings):** Live dropdown to switch male studio voices (`Puck`, `Zubenelgenubi`, `Fenrir`, `Charon`, `Orus`) and customize the Jarvis-satire persona prompt without editing code.
3. **PiNiance Desktop (`desktop/` - Tauri v2 Dual-Window, Rust + WebView2, Windows):**
   - **Window 1 (`overlay` — 100% Pure Click-Through HUD):** Permanently click-through transparent companion (`set_ignore_cursor_events(true)` always — never traps clicks, Interactive Overlay removed from Tray), displaying sharp Technical Monolith HUD card + `RadenianceRig` bust in chosen corner + subtle Sakura Pink -> Sky Cyan edge aura active ONLY while listening/speaking.
   - **Window 2 (`control` — Native Desktop Control Center):** Standard resizable Windows utility window (Minimize/Maximize/Close-to-Tray) for real-time customization: live Hold-to-Talk hotkey switcher (default `Ctrl+Shift+Space`, switchable to `Right Alt`, `Ctrl+Alt+Space`, `F9`), visual 4-corner HUD picker, Auto-Hide/Aura/Chime controls, Voice & Persona studio, API Secret config, diagnostics, and live event stream.
   - **Native Instant Laptop Control Toolkit (Rust):** Executes safe local commands (`open_app`, `close_app`, `get_active_window`, `open_url`, `browser_pilot`, `media_control`) in `<1s`, gates power commands (`lock`/`sleep`) behind explicit confirmation, and bridges complex tasks asynchronously to local **`agy` CLI (`agy.exe --print --mode auto`)** with spoken DataChannel feedback + Telegram reports.

---

## 3. Core Functional Requirements

### 3.1 Male Voice Persona, Live Expression Sync & Schedule Awareness
- **Default Voice:** **`Puck`** (male upbeat studio voice on `gemini-live-1`, `id-ID`), switchable at runtime via Settings (`Puck`, `Zubenelgenubi`, `Fenrir`, `Charon`, `Orus`).
- **Default Persona Style:** Jarvis-inspired companion addressing the user as **"Bos"** using natural **"aku / kamu"** Indonesian mixed with crisp English tech terms, with occasional dry/satirical humor matched to context.
- **Live Expression Sync (`set_avatar_expression`):** Real-time mapping to `RadenianceRig`'s 10 expressions, 14 poses, and 8 comic FX on both PWA and Desktop Overlay.
- **Live Schedule Awareness, Creation & Web Grounding (`get_today_schedule`, `create_calendar_event`, `google_search`):** PiNiance reads upcoming Google Calendar events, creates new timed events natively in `<1s`, and uses native `google_search` grounding (Rp0) for real-time places, hours, weather, news, and music lookup.
- **Live Token & Free-Tier Quota Telemetry:** Reads real cumulative `usage` (`total_input_tokens`, `total_output_tokens`, `total_thought_tokens`) from `gemini-live-1` `interaction.status_update` events + daily Free-Tier session count (`sessions_today / 20 RPD`), firing visual + audio low-quota alerts before hitting limits.

### 3.2 Persistent Audio-Only Live Voice & Zero Token Waste
- **Audio-Only Privacy:** Never streams screen/camera frames to `gemini-live-1`.
- **Single Persistent Session:** Uses `gemini-live-1` (`v1beta` Live Interactions WebRTC with binary DataChannel UTF-8 decoding & streaming `output.transcript.delta` captions) native **automatic idle suspend** (up to 24h connection lifetime, **zero fake silence heartbeats**).
- **Hold-to-Talk (Default) + Hands-Free Toggle:** Holding PiNiance's body (PWA) or **Right Alt (`VK_RMENU`)** / backup `Ctrl+Shift+Space` (Desktop) unmutes the mic cleanly; releasing mutes immediately.

### 3.3 Instant Whitelisted Laptop Control & Async `agy` CLI Delegation
- **Auto-Allowed (Instant `<1s` via Rust / WebSocket Broadcast):**
  - `open_app(apps[])` & `close_app(apps[])`: Launches or gracefully closes whitelisted Windows apps (`chrome`, `whatsapp`, `spotify`, `vscode`, `discord`, `explorer`, `notepad`, `terminal`, `calculator`).
  - `get_active_window()`: Reads current Windows foreground window title and process name (`GetForegroundWindow`, 0 vision tokens) so PiNiance knows what Bos is viewing.
  - `open_url(url)`: Opens allowlisted HTTPS URLs (Google Meet, Zoom, Teams, CeLOE LMS, GitHub, Google Drive/Docs/Calendar/Gmail, YouTube, YouTube Music, Vercel, Supabase, Gemini, localhost).
  - `browser_pilot(action, query, url)`: Dedicated CDP Chrome Pilot (`scripts/browser-pilot.mjs`, persistent `%LOCALAPPDATA%\PiNiance\chrome-pilot` profile) injecting a real Sakura Pink (`#EE6B98`) visual cursor + mini PiNiance head + status pill for fast YouTube Music (`yt_music_play`, `yt_music_queue`) and YouTube (`youtube_play`) voice control.
  - `media_control(action)`: Controls Windows system volume & playback (`volume_up`, `volume_down`, `mute_toggle`, `play_pause`, `next_track`, `prev_track`).
- **Async `agy` CLI Delegation (`delegate_to_antigravity` + Voice-in-the-Loop `confirm_pending_action`):**
  - Auto-discovers `agy.exe`, runs `agy.exe --print --mode auto --add-dir <workspace> "<task>" --output-format text --print-timeout 5m` asynchronously in background (never blocks Gemini Live voice, never passes `--dangerously-skip-permissions`).
  - On completion, wakes Desktop Overlay with a chime + concise summary, injects `[LAPORAN ANTIGRAVITY]` into the live WebRTC DataChannel so PiNiance speaks the result out loud, AND reports to Backend (`POST /api/antigravity/report`) for Supabase Audit Logs + Telegram Bot push notification.
  - Confirmation-gated actions support both visual buttons and voice approval via `confirm_pending_action(approve)`.
- **Confirmation-Gated (Never Auto-Executed):**
  - `power_action("lock" | "sleep")`
  - Sending external emails (`gmail.messages.send`) or messages
  - Deleting/overwriting local files, shutdown/restart, or arbitrary shell commands.

### 3.4 Natural 3-Layer Calendar Intelligence & Inbound Monitoring (Rp0 Core)
- **Google Calendar (3-Layer Natural Context Filter — No Mandatory `[PECUT]` Tag!):**
  - **Layer 1 (Zero-Token Rules):** Auto-skip all-day events or titles containing `[SKIP]`/`[IGNORE]`; auto-track events with online meeting URLs (Meet/Zoom/Teams) or explicit `[PECUT]`/`[EMERGENCY]` tags.
  - **Layer 2 (Cached Natural AI Triage):** Normal timed events without links are evaluated **once per event revision (`id:updated`)** using `gemini-helium` (with deterministic fallback) to understand whether the event is an important commitment (class, lab/praktikum, deadline, interview, meeting) vs routine/casual note (gym, chores, casual reminder) — zero repeated token waste across polls!
  - **Layer 3 (On-Demand Voice Read):** `get_today_schedule` reads the full upcoming 24h Calendar + tracked items on demand.
- **Gmail (Official OAuth2):** Deterministic pre-filter + `gemini-helium` urgency triage + adaptive tone reply drafting (`FORMAL_ACADEMIC`, `FORMAL_BUSINESS`, `CASUAL_POLITE`) with mandatory confirmation gate.
- **Alerts & Sound:** Dispatches Telegram Bot inline-button alerts AND real-time WebSocket events triggering Web Audio chimes + floating banners in PWA & Desktop Overlay.

---

## 4. Phased Delivery Roadmap
- **Phase 1, 2, 2C (Complete):** Go Brain (`backend/`), Supabase Postgres, Google Calendar/Gmail OAuth2, Telegram Bot, Soft Minimalist PWA (`frontend/`), native Tauri v2 Desktop Overlay (`desktop/`), male `Puck` voice, live `RadenianceRig` expressions, binary WebRTC DataChannel decoding, and whitelisted laptop control.
- **Phase 2D & 2E (Complete — "Jarvis Is Real" + Mobile Remote Rp0):**
  - Async `agy.exe` CLI bridge (`piniance-desktop.exe` -> local Antigravity) with Overlay + Telegram completion reporting.
  - 3-Layer Natural Calendar Context Understanding (cached `gemini-helium`, zero mandatory `[PECUT]` tags) + `get_today_schedule` & native `create_calendar_event` (`CalendarEventsScope`) live voice tools.
  - Single-process static PWA serving from Backend Go (`http://localhost:8090`) + one-click PowerShell daily launcher (`scripts/start-piniance.ps1`) with Rp0 **`-Tunnel`** mode (`cloudflared` HTTPS tunnel + automatic Telegram mobile link push + `/mobile` bot command).
- **Phase 2F (Current — "Jarvis Reflexes, Browser Pilot & Token Guard"):**
  - Native `google_search` grounding in `gemini-live-1`, `close_app`, `get_active_window`, `confirm_pending_action`, and `browser_pilot` (CDP Chrome Pilot with Sakura Pink cursor + mini PiNiance head for YouTube Music / YouTube).
  - Right-Alt (`VK_RMENU`) Hold-to-Talk, remote overlay auto-hide fix, spoken Antigravity result injection over WebRTC DataChannel, and `agy --mode auto --add-dir`.
  - Live Token & Free-Tier Quota meter (`interaction.status_update.usage` + daily RPD counter) with "Whop whop!" low-quota alert + Cloudflare Named Tunnel (`piniance.den.my.id`) support in launcher.
- **Phase 2G (Complete — Dual-Window Desktop Control Center + Responsive Web/Mobile Overhaul):**
  - Dual-window Tauri v2 (`control` Technical Monolith native Control Center with Minimize/Maximize/Close-to-Tray + permanent pure click-through `overlay` HUD), cleaned-up 4-item Tray menu, live configurable PTT hotkey engine (default `Ctrl+Shift+Space`, switchable to `Right Alt` / `Ctrl+Alt+Space` / `F9`).
  - Distinct Desktop 2-Column Command Deck vs Mobile One-Handed Bottom-Nav PWA (`frontend/`) + `yt_music_toggle` in `browser-pilot.mjs` to prevent global media key collisions across Virtual Desktops.
- **Phase 3A (Complete — PiNiance SkyDive Engine):**
  - Native Win32 `BitBlt` capture + warm Windows UI Automation (`scripts/win-uia.ps1`, password-blacklisted) + Go Brain Vision planner + full-desktop Sakura Pink cursor + `Double-Esc` hard kill switch.
- **Phase 3B (Current — SkyDive Pro Hardening + Hermes-Lite Self-Learning Memory & Skills):**
  - Plug `GmailWatcher` evaluated-ID cache leak (zero repeated 90s AI calls) + multi-model cascade (`gemini-3.5-flash-lite` -> `gemini-helium` -> `gemini-3.1-flash-lite`) + automatic **`agy.exe` Google AI Pro fallback** for SkyDive so 429 walls never break runs.
  - Antigravity-style SkyDive UX: remove accidental mouse-move auto-cancel & confusing `Max Steps` UI slider, add 3px Sakura Pink active desktop frame + dedicated clickable top-center floating **`⏹ STOP SKYDIVE (Esc×2)`** window (`stopbar`), and prioritize `google_search` + `open_url` for public web/GitHub repo lookups.
  - Hermes-Lite 2-Tier Memory (`user_memories`: bounded top-35 `core` + unlimited Postgres FTS `archive` via `recall_memory`/`save_memory`), inspectable progressive-disclosure playbooks (`skills/*.md`), silent Background Reflection Learning Loop (`POST /api/memory/reflect`), and Memory & Skills Inspector UI.
- **Phase 4A (Deferred — Optional Paid / Unofficial):** Twilio Outbound PSTN Escalation Call + WhatsApp `whatsmeow` + 24/7 VPS deployment.
- **Phase 4B (Future / Hardware-Network):** Wake-on-LAN (WoL) remote laptop wake-up via router/ESP32 magic packet.
