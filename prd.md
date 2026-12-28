# Product Requirement Document (PRD): PiNiance (Pecut Piti)

## 1. Product Overview
**PiNiance** (codename: **Pecut Piti**) is a personal, single-user proactive AI assistant ("Jarvis for procrastinators") combining a 24/7 Golang Cloud Brain, a decoupled Vite + React PWA Dashboard, a local Windows Laptop Agent, and Google Antigravity integration. It monitors schedules and urgent messages, enforces discipline through tiered Telegram notifications escalating to persuasive real-time AI phone calls, drafts tone-adaptive replies via voice, and executes safe local workstation workflows via wake-word activation.

---

## 2. System Architecture (Decoupled)

1. **PiNiance Brain (`backend/` - Cloud 24/7, Golang):**
   - Pure Golang REST API + WebSocket server running continuously on a lightweight VPS / Always-Free VM.
   - Database: **Supabase PostgreSQL** (Free Tier).
   - Responsibilities: Google OAuth2 watchers (Google Calendar & Gmail), 3-tier escalation state machine (Go goroutines & persistent DB state), Telegram Bot client (inline buttons & voice note handler), Twilio Media Streams WebSocket bridge, and Gemini Live API (`gemini-live-1`, `v1beta`) interaction & ephemeral `auth_tokens` minting.
2. **PiNiance Dashboard (`frontend/` - Decoupled Vite + React + TypeScript PWA):**
   - Communicates strictly via REST API & WebSocket with PiNiance Brain.
   - Displays tracked events, active escalation countdowns, call/reply audit logs, user presence state (`AWAY`, `OTW`, `HOME`), Quiet Hours / Kill Switch controls, and zero-cost browser WebRTC live voice sessions (`gemini-live-1` ephemeral `auth_tokens`).
   - Renders the live animated **PiNiance Character** using the zero-dependency 2D procedural Canvas rig (`RadenianceRig`).
3. **PiNiance Laptop Agent (`agent/` - Local Windows Background Daemon):**
   - Lightweight system tray app on Axioo Pongo 725 (RTX 2050, Windows).
   - Local wake-word detection (`"Oy PiNiance"`, plus fallback hotkey `Ctrl+Shift+P`), Silero VAD, and local `faster-whisper` STT (configured with `initial_prompt` for `"PiNiance"`, `"Radeniance"`, `"Telkom University"`, `"CeLOE LMS"`).
   - Auto-hide floating corner HUD rendering `RadenianceRig` only when invoked.
   - Executes safe local actions directly (e.g., auto-opening Google Meet URLs on `"Oy PiNiance, dah nyampe"` when user state is `OTW`) and dispatches complex agentic tasks (CeLOE LMS checks, Google Drive shortcut fallbacks) to local Antigravity (`ConversationService` / CLI).

---

## 3. Core Functional Requirements

### 3.1 Inbound Filtering Rules
- **Google Calendar (Hybrid Filter):** Triggers escalation only if the event title contains `[PECUT]` OR the event contains an online meeting link (Google Meet / Zoom). Standard study or gym blocks do not trigger phone calls.
- **Gmail (Official OAuth2):** Deterministic Go pre-filter drops Promotions, Social, and Newsletters. Remaining inbox threads are classified by Gemini Flash into `NORMAL`, `URGENT`, or `CRITICAL` (requires action in `< 60 minutes`).
- **WhatsApp (Phase 2 - `whatsmeow`):** Strict Read-Only watcher on whitelisted contacts/groups + explicit user confirmation required before sending any outbound message.

### 3.2 3-Tier Escalation State Machine & Guardrails
- **Tier 1 - Scheduled Meetings (`> 60m` away):** Start at `H-60m` -> 3x Telegram inline-button notifications every `10 minutes` (`H-60m`, `H-50m`, `H-40m`) -> Unconfirmed at `H-30m` triggers Twilio outbound PSTN call.
- **Tier 2 - Urgent Messages/Emails:** 3x Telegram notifications every `5 minutes` (`0m`, `+5m`, `+10m`) -> Unconfirmed at `+15m` triggers Twilio outbound PSTN call.
- **Tier 3 - Critical / Sub-60m Deadlines:** Fast-track `1x` high-priority Telegram notification -> Unconfirmed after `5 minutes` immediately triggers Twilio outbound PSTN call.
- **Safety Guardrails:**
  - Quiet Hours enforced `23:00 - 06:00 WIB` (calls held unless explicitly tagged `[EMERGENCY]`).
  - Hard cap of maximum `1` answered call (or max `1` retry after `3 minutes` if unanswered) per event/thread to prevent Twilio billing loops.
  - Global Kill Switch / Mute toggle accessible from both Telegram (`/mute`) and PWA Dashboard.

### 3.3 Persuasive Voice Call & Adaptive Reply Drafting
- **Outbound Call (Ignored State):** Twilio Voice streams bidirectional audio to `gemini-live-1` (`v1beta`) injected with event/email context. Persona pushes back blak-blakan at least once with concrete reasoning if the user tries to skip, then updates state via function calling (`set_user_state("otw")`, `confirm_event`, or `decline_event`).
- **User-Initiated Voice Reply (Hybrid Cost-Saving):** User never dials international Twilio numbers. User initiates voice via PWA WebRTC Live Voice (`[Live Voice PiNiance]` button in Telegram) or Telegram Voice Note (`Rp0` phone credit).
- **Adaptive Tone & Mandatory Send Confirmation:**
  - Automatically drafts formal Indonesian/English for academic (`@telkomuniversity.ac.id`) or HR/corporate senders, and casual-polite style for peers.
  - PiNiance MUST read back or display the draft and receive explicit confirmation before executing `gmail.messages.send` (otherwise saves as a Gmail Draft).

### 3.4 Character & Visual Presence (`RadenianceRig`)
- **Asset Source:** Reuses the deterministic zero-dependency 2D Canvas procedural rig (`radeniance-rig.js` from `piti-sv-generator`, preserving the locked `radeniance` Visual DNA: compact `~1:2.3` chibi, dark rectangular glasses, Sakura Pink hoodie `#EE6B98`, Sky Cyan cargo `#3EB4D4`, detached floating hands, auto-blink, and lip-sync).
- **State Mapping:**
  - `idle`: `expression: 'neutral'`, `pose: 'idle'`, `motion: 'idle'`
  - `listening`: `expression: 'happy'`, `pose: 'wave'`
  - `thinking`: `expression: 'thinking'`, `pose: 'chinThink'`, `fx: 'question'`
  - `speaking`: `motion: 'talk'`, `speaking: true` (audio-reactive to WebRTC/TTS output)
  - `pecut`: `expression: 'annoyed'` or `'deadpan'`, `pose: 'hips'` / `'holdPhone'`, `fx: 'anger'`
- **3 Display Surfaces:**
  1. **PWA Dashboard & WebRTC Call Screen:** Primary interactive Canvas avatar with audio visualizer.
  2. **Laptop Auto-Hide Corner HUD:** Appears bottom-right only while wake-word/command is active, then auto-hides to System Tray.
  3. **Twilio Contact & Telegram Bot Profile:** Static exported PNGs (`annoyed + anger` for Twilio phone contact; `wink + ok` for Telegram Bot avatar).

### 3.5 Execution Security Boundaries (Laptop Agent)
- **Auto-Allowed:** Opening meeting URLs, reading calendar/inbox summaries, checking CeLOE LMS modules, downloading permitted files, creating Google Drive shortcuts when owner disables file download (with API rate-limit retry/backoff).
- **Confirmation-Gated:** Sending any external email/chat, deleting/overwriting local files, system shutdown/restart, or running arbitrary shell commands.

---

## 4. Phased Delivery Roadmap
- **Phase 1A (Core Brain MVP):** Go server + Supabase PostgreSQL schema + Google Calendar & Gmail OAuth2 watchers + 3-Tier Telegram escalation state machine + Kill Switch.
- **Phase 1B (Live Voice & PWA):** Twilio outbound call + `gemini-live-1` persuasion & reply drafting + Vite React PWA (`RadenianceRig` live avatar + WebRTC voice + Dashboard).
- **Phase 1C (Laptop Agent):** `"Oy PiNiance"` wake word + local `faster-whisper` + Auto-Hide `RadenianceRig` Corner HUD + Antigravity local bridge + `OTW -> HOME` auto-open Meet flow.
- **Phase 2 (Expansion):** WhatsApp `whatsmeow` (Read-Only watcher + Confirm-before-send) & scheduled CeLOE LMS module checker.
