# Product Requirement Document (PRD v3): PiNiance (Pecut Piti)

## 1. Product Overview
**PiNiance** (codename: **Pecut Piti**) is a personal, single-user, **Rp0-operational** proactive AI companion combining a Golang Cloud Brain (`backend/`), a Soft Minimalist Mobile-First Vite + React PWA (`frontend/`), a native Tauri v2 Windows Desktop Overlay (`desktop/`), and Google Antigravity integration. PiNiance speaks with a male Jarvis-inspired persona (`Puck`), reacts live with procedural 2D facial expressions (`RadenianceRig`), plays crisp audio chimes on alerts, controls whitelisted Windows apps/media instantly via live voice, and delegates heavy tasks to local Antigravity.

*(Note: Paid/unofficial phone & messaging add-ons — Twilio Voice PSTN and WhatsApp `whatsmeow` — are intentionally deferred to Phase 3 so Phase 2 stays 100% Rp0 operational while perfecting core UX, voice persona, expressions, and laptop control.)*

---

## 2. System Architecture (Decoupled)

1. **PiNiance Brain (`backend/` - Golang 1.24, default local port `8090`):**
   - Pure Golang REST API + WebSocket server backed by **Supabase PostgreSQL** (`bigint identity` PKs, partial indexes, RLS enabled).
   - Manages Google OAuth2 watchers (Google Calendar hybrid filter & Gmail primary triage), 3-tier Telegram Bot escalation notifications, adaptive reply drafting (mandatory send confirmation), persisted **voice & persona settings** (`voice_name`, `persona_prompt`), and **Gemini Live (`gemini-live-1`, `v1beta`)** ephemeral `auth_tokens` minting.
2. **PiNiance Mobile-First PWA (`frontend/` - Vite + React 19 + TypeScript + Tailwind v4):**
   - **Soft Minimalist Rounded UI:** Unified `rounded-3xl` / `rounded-2xl` / pill geometry, calm dark & light palettes, zero debug/test clutter.
   - **Body-as-Hold-to-Talk Stage:** On mobile and desktop, **pressing & holding PiNiance's `RadenianceRig` body** acts directly as the tactile Hold-to-Talk control (soft squish-bounce, Sakura Pink `#EE6B98` -> Sky Cyan `#3EB4D4` breathing aura, Web Audio ping feedback, plus `Space` hold and 1-click **Hands-Free Live** toggle).
   - **Audio Notification Chimes:** Synthesized Web Audio notification chimes + floating top toast banners whenever a new escalation alert arrives over WebSocket (paired with Telegram Bot push alerts with custom ringtone on Android).
   - **Voice & Persona Studio (in Settings):** Live dropdown to switch male studio voices (`Puck`, `Zubenelgenubi`, `Fenrir`, `Charon`, `Orus`) and customize the Jarvis-satire persona prompt without editing code.
3. **PiNiance Desktop Overlay (`desktop/` - Tauri v2, Rust + WebView2, Windows):**
   - Hidden-by-default (`visible: false`) click-through transparent companion (~20-40 MB RAM) with embedded `dist` assets (`custom-protocol`).
   - Subtle click-through Sakura Pink -> Sky Cyan edge aura active ONLY while `LISTENING` or `SPEAKING`, plus Snap-to-Corner (`Alt+Click`) `RadenianceRig` card that auto-hides after idle.
   - Global **Hold-to-Talk** (`Ctrl+Shift+Space`) + System Tray controls.
   - **Native Instant Laptop Control Toolkit (Rust):** Executes safe local commands (`open_app`, `open_url`, `media_control`) in `<1s`, gates power commands (`lock`/`sleep`) behind explicit confirmation, and bridges complex tasks to local Antigravity (`ConversationService`).

---

## 3. Core Functional Requirements

### 3.1 Male Voice Persona & Live Expression Sync
- **Default Voice:** **`Puck`** (male upbeat studio voice on `gemini-live-1`, `id-ID`), switchable at runtime via Settings (`Puck`, `Zubenelgenubi`, `Fenrir`, `Charon`, `Orus`).
- **Default Persona Style:** Jarvis-inspired companion addressing the user as **"Bos"** using natural **"aku / kamu"** Indonesian mixed with crisp English tech terms, with occasional dry/satirical humor matched to context (never cringey or excessive).
- **Live Expression Sync (`set_avatar_expression`):** `gemini-live-1` is equipped with a lightweight tool `set_avatar_expression(expression, pose, fx)` mapped directly to `RadenianceRig`'s 10 expressions (`neutral`, `happy`, `laugh`, `deadpan`, `thinking`, `surprised`, `annoyed`, `wink`, `excited`, `worried`), 14 poses, and 8 comic FX (`none`, `question`, `exclaim`, `ok`, `sparkle`, `anger`, `sweat`, `idea`). Expressions update in real time mid-conversation on both PWA and Desktop Overlay.

### 3.2 Persistent Audio-Only Live Voice & Zero Token Waste
- **Audio-Only Privacy:** Never streams screen/camera frames to `gemini-live-1`.
- **Single Persistent Session:** Uses `gemini-live-1` (`v1beta` Live Interactions WebRTC) native **automatic idle suspend** (up to 24h connection lifetime, **zero fake silence heartbeats**).
- **Hold-to-Talk (Default) + Hands-Free Toggle:** Holding PiNiance's body (PWA) or `Ctrl+Shift+Space` (Desktop) unmutes the mic cleanly so thinking pauses (`"eeee..."`) never trigger premature turn cutoffs; releasing mutes immediately (0 audio tokens consumed while idle or waiting for Antigravity).

### 3.3 Instant Whitelisted Laptop Control & Security Boundaries
- **Auto-Allowed (Instant `<1s` via Rust / WebSocket Broadcast from Phone or Desktop):**
  - `open_app(apps[])`: Launches whitelisted Windows apps (`chrome`, `whatsapp`, `spotify`, `vscode`, `discord`, `explorer`, `notepad`, `terminal`, `calculator`).
  - `open_url(url)`: Opens allowlisted HTTPS URLs (Google Meet, Zoom, Teams, CeLOE LMS, GitHub, Google Drive/Calendar/Gmail, YouTube, localhost).
  - `media_control(action)`: Controls Windows system volume & playback (`volume_up`, `volume_down`, `mute_toggle`, `play_pause`, `next_track`, `prev_track`).
  - `delegate_to_antigravity(task)` for safe read/research/LMS/Drive shortcut tasks.
- **Confirmation-Gated (Never Auto-Executed):**
  - `power_action("lock" | "sleep")`
  - Sending external emails (`gmail.messages.send`) or messages
  - Deleting/overwriting local files, shutdown/restart, or arbitrary shell commands.

### 3.4 Inbound Monitoring, Audio Alerts & Escalation (Rp0 Core)
- **Google Calendar (Hybrid Filter):** Tracks `[PECUT]`, `[EMERGENCY]`, or online meeting URLs (Meet/Zoom/Teams).
- **Gmail (Official OAuth2):** Deterministic pre-filter + `gemini-helium` urgency triage + adaptive tone reply drafting (`FORMAL_ACADEMIC`, `FORMAL_BUSINESS`, `CASUAL_POLITE`) with mandatory confirmation gate.
- **Alerts & Sound:** Dispatches Telegram Bot inline-button alerts (Android custom notification ringtone + `[Live Voice PiNiance]` link) AND real-time WebSocket events triggering Web Audio chimes + floating banners in PWA & Desktop Overlay.

---

## 4. Phased Delivery Roadmap
- **Phase 1 & 2 (Baseline Complete):** Go Brain (`backend/`), Supabase Postgres, Google Calendar/Gmail OAuth2, Telegram Bot, Soft Minimalist PWA (`frontend/`), and native Tauri v2 Desktop Overlay (`desktop/`).
- **Phase 2C (Current Focus — Rp0 Design, Persona, Expressions & Laptop Control):**
  - Switch default voice to **`Puck`** (male) + persist `voice_name` & `persona_prompt` in Supabase (`002_persona_settings.sql`) with Jarvis-satire ("Bos") default and Settings Voice/Persona Picker.
  - Add **`set_avatar_expression`**, **`open_app`**, **`open_url`**, **`media_control`**, and gated **`power_action`** tools across `backend/`, `frontend/`, and `desktop/` (allowing voice from either Phone PWA or Desktop Overlay to control the laptop in real time over WebSocket!).
  - Upgrade Mobile/Web PWA Live Voice to **Body-as-Hold-to-Talk** (`RadenianceAvatar` interactive press-hold with squish-bounce, aura, and Web Audio chimes) + floating audio notification toast banners.
  - Recompile `piniance-desktop.exe` (`--features custom-protocol`) with full whitelisted Windows app launcher, media keys, and gated sleep/lock commands.
- **Phase 3 (Deferred — Optional Paid / Unofficial):** Twilio Outbound PSTN Escalation Call + WhatsApp `whatsmeow` (Read-Only watcher + Confirm-before-send) + 24/7 VPS deployment.
- **Phase 4 (Future / Hardware-Network):** Wake-on-LAN (WoL) remote laptop wake-up via router/ESP32 magic packet + full remote sleep/wake lifecycle.
