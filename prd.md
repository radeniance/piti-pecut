# Product Requirement Document (PRD v2): PiNiance (Pecut Piti)

## 1. Product Overview
**PiNiance** (codename: **Pecut Piti**) is a personal, single-user proactive AI assistant ("Jarvis / SkyDive-style AI companion for procrastinators") combining a 24/7 Golang Cloud Brain, a Soft Minimalist Vite + React PWA Dashboard, a lightweight Tauri v2 Windows Desktop Overlay, and Google Antigravity integration. It monitors schedules and urgent messages, enforces discipline through tiered Telegram notifications escalating to persuasive real-time AI phone calls, drafts tone-adaptive replies via voice, and lets the user talk live with an animated on-screen companion that delegates heavy laptop/browser tasks to Antigravity.

---

## 2. System Architecture (Decoupled)

1. **PiNiance Brain (`backend/` - Cloud 24/7, Golang):**
   - Pure Golang REST API + WebSocket server running continuously on a lightweight VPS / Always-Free VM (default local dev port: `8090` to avoid Windows `8080` conflicts).
   - Database: **Supabase PostgreSQL** (Free Tier) with sequential `bigint identity` PKs, partial indexes, and RLS enabled.
   - Responsibilities: Google OAuth2 watchers (Google Calendar & Gmail), 3-tier escalation state machine, Telegram Bot client (inline buttons & commands), Twilio Media Streams WebSocket bridge, and Gemini Live API (`gemini-live-1`, `v1beta`) interaction & ephemeral `auth_tokens` minting.
2. **PiNiance Dashboard (`frontend/` - Decoupled Vite + React + TypeScript PWA):**
   - Communicates strictly via REST API & WebSocket with PiNiance Brain.
   - **Design System (v2 - Soft Minimalist):** Clean, calm consumer-grade minimalist layout with one consistent rounded geometry (`16px-20px` cards, pill controls, generous breathing room, refined dark/light themes, subtle Sakura Pink `#EE6B98` & Sky Cyan `#3EB4D4` accents).
   - **Production-Only Surface:** No `QUICK TEST ITEM` simulator clutter in the main UI; tracked events and emails flow exclusively from real Google Calendar/Gmail integrations (dev test triggers live strictly in CLI/API).
   - Features: live `RadenianceRig` status card, active tracked agenda & urgent inbox cards, presence state (`AWAY`, `OTW`, `HOME`), Quiet Hours / Kill Switch toggle, zero-cost browser WebRTC live voice (`gemini-live-1`), and mandatory Gmail Reply Draft confirmation gate.
3. **PiNiance Desktop Overlay (`desktop/` - Tauri v2, Rust + WebView2, Windows):**
   - Ultra-lightweight (~20-40 MB RAM) background companion replacing raw terminal interaction on Axioo Pongo 725 (Windows 11).
   - **Ambient Edge Aura (Click-Through):** Frameless transparent always-on-top overlay rendering a subtle `6px-10px` Sakura Pink (`#EE6B98`) to Sky Cyan (`#3EB4D4`) inner border glow around the screen ONLY while `LISTENING` or `SPEAKING`, fading smoothly to `opacity: 0` when idle. Strictly click-through (`set_ignore_cursor_events(true)`) so mouse input passes unimpeded to underlying apps.
   - **Docked Snap-to-Corner Avatar:** Renders `RadenianceRig` in a compact rounded pill/card docked cleanly at bottom-right above the taskbar, auto-hiding when idle, repositionable to another corner only via `Alt + Drag` to prevent accidental clicks during work.
   - **Dual-Brain Voice Engine (Option B):**
     - Front-end live voice via a **single persistent `gemini-live-1` (`v1beta` WebRTC) session** (up to 24h lifetime with **automatic idle suspend**, NO fake silence heartbeats, zero wasted audio tokens while waiting).
     - Heavy workstation/browser execution delegated via `delegate_to_antigravity(task)` tool to local Antigravity (`ConversationService`), consuming the user's Google AI Pro quota.
     - **Dual-Mode Mic Control (1-Click Toggle):**
       - Default **`Hold-to-Talk`** (global hotkey e.g. `Right Alt` / `Ctrl+Space`): unmutes mic while held and mutes on release, eliminating premature cutoffs during thinking pauses (`"eeee..."`) and burning 0 audio tokens when idle.
       - Optional **`Hands-Free Live`** toggle for casual continuous conversation while moving around the room.
   - Retains lightweight Python helper (`agent/`) as optional local CLI/STT fallback.

---

## 3. Core Functional Requirements

### 3.1 Inbound Filtering Rules
- **Google Calendar (Hybrid Filter):** Triggers escalation only if the event title contains `[PECUT]` / `[EMERGENCY]` OR contains an online meeting link (Google Meet / Zoom / Teams). Standard study or gym blocks do not trigger phone calls.
- **Gmail (Official OAuth2):** Deterministic Go pre-filter drops Promotions, Social, and Newsletters (while preserving critical deployment alerts from Vercel/GitHub/Supabase/Cloudflare). Remaining inbox threads are classified by Gemini (`gemini-helium`) into `NORMAL`, `URGENT`, or `CRITICAL` (`< 60 minutes` action needed).
- **WhatsApp (Phase 2 - `whatsmeow`):** Strict Read-Only watcher on whitelisted contacts/groups + explicit user confirmation required before sending any outbound message.

### 3.2 3-Tier Escalation State Machine & Guardrails
- **Tier 1 - Scheduled Meetings (`> 60m` away):** Start at `H-60m` -> 3x Telegram inline-button notifications every `10 minutes` (`H-60m`, `H-50m`, `H-40m`) -> Unconfirmed at `H-30m` triggers Twilio outbound PSTN call.
- **Tier 2 - Urgent Messages/Emails:** 3x Telegram notifications every `5 minutes` (`0m`, `+5m`, `+10m`) -> Unconfirmed at `+15m` triggers Twilio outbound PSTN call.
- **Tier 3 - Critical / Sub-60m Deadlines:** Fast-track `1x` high-priority Telegram notification -> Unconfirmed after `5 minutes` immediately triggers Twilio outbound PSTN call.
- **Safety Guardrails:**
  - Quiet Hours enforced `23:00 - 06:00 WIB` (calls held unless explicitly tagged `[EMERGENCY]`).
  - Hard cap of maximum `1` answered call (or max `1` retry after `3 minutes` if unanswered) per event/thread.
  - Global Kill Switch / Mute toggle accessible from Telegram (`/mute`), PWA Dashboard, and Desktop Overlay.

### 3.3 Persuasive Voice Call & Adaptive Reply Drafting
- **Outbound Call (Ignored State):** Twilio Voice streams bidirectional audio to `gemini-live-1` (`v1beta`) injected with event/email context. Persona pushes back blak-blakan at least once with concrete reasoning if the user tries to skip, then updates state via function calling (`set_user_state("OTW")`, `confirm_event`, or `decline_event`).
- **User-Initiated Voice Reply (Hybrid Cost-Saving):** User never dials international Twilio numbers. User initiates voice via PWA WebRTC Live Voice (`[Live Voice PiNiance]` button in Telegram), Desktop Overlay, or Telegram Voice Note (`Rp0` phone credit).
- **Adaptive Tone & Mandatory Send Confirmation:**
  - Automatically drafts formal Indonesian/English for academic (`@telkomuniversity.ac.id`) or HR/corporate senders, and casual-polite style for peers.
  - PiNiance MUST read back or display the draft and receive explicit confirmation before executing `gmail.messages.send` (otherwise saves as a Gmail Draft).

### 3.4 Character & Visual Presence (`RadenianceRig`)
- **Asset Source:** Reuses the deterministic zero-dependency 2D Canvas procedural rig (`radeniance-rig.js`, preserving the locked `radeniance` Visual DNA: compact `~1:2.3` chibi, dark rectangular glasses, Sakura Pink hoodie `#EE6B98`, Sky Cyan cargo `#3EB4D4`, detached floating hands, auto-blink, and lip-sync).
- **State Mapping:**
  - `idle`: `expression: 'neutral'`, `pose: 'idle'`, `motion: 'idle'`
  - `listening`: `expression: 'happy'`, `pose: 'wave'` + smooth pink-cyan ambient edge glow
  - `thinking`: `expression: 'thinking'`, `pose: 'chinThink'`, `fx: 'question'`
  - `speaking`: `motion: 'talk'`, `speaking: true` (audio-reactive to WebRTC output)
  - `pecut`: `expression: 'annoyed'` or `'deadpan'`, `pose: 'hips'` / `'holdPhone'`, `fx: 'anger'`
- **3 Display Surfaces:**
  1. **PWA Dashboard & WebRTC Call Screen (Soft Minimalist):** Rounded cards + audio-reactive `RadenianceRig`.
  2. **Windows Tauri v2 Desktop Overlay:** Click-through Sakura Pink / Sky Cyan ambient border glow when active + Snap-to-Corner auto-hide `RadenianceRig`.
  3. **Twilio Contact & Telegram Bot Profile:** Static exported PNGs (`annoyed + anger` for Twilio phone contact; `wink + ok` for Telegram Bot avatar).

### 3.5 Execution Security Boundaries (Desktop Overlay & Brain)
- **Auto-Allowed:** Opening meeting URLs (`OTW -> HOME`), reading calendar/inbox summaries, checking CeLOE LMS modules, downloading permitted files, creating Google Drive shortcuts when owner disables download (with API rate-limit retry/backoff), delegating read/research tasks to local Antigravity.
- **Confirmation-Gated:** Sending any external email/chat, deleting/overwriting local files, system shutdown/restart, or running arbitrary shell commands.

---

## 4. Phased Delivery Roadmap
- **Phase 1 (Complete - v1 Baseline):** Go Brain (`backend/`), initial PWA (`frontend/`), and Python CLI/HUD agent (`agent/`).
- **Phase 2A (v2 UX Polish & Dev Hygiene):**
  - Standardize local dev port to `8090` and align `API_SECRET` across `.env.example` templates.
  - Redesign `frontend/` PWA to **Soft Minimalist** rounded aesthetic, remove `QUICK TEST ITEM` panel from main UI, and refine Live Voice persistent session with Hold-to-Talk + Hands-Free toggle.
  - Add `delegate_to_antigravity` backend/bridge tool & security boundary checks.
- **Phase 2B (Tauri v2 Desktop Overlay):**
  - Scaffold `desktop/` Tauri v2 (Rust + WebView2 + React/Canvas) overlay with click-through pink-cyan edge aura, Snap-to-Corner `RadenianceRig`, global Hold-to-Talk hotkey (`Right Alt` / `Ctrl+Space`), persistent `gemini-live-1` WebRTC session (auto-suspend, zero fake heartbeats), and local Antigravity `ConversationService` delegation.
- **Phase 3 (Expansion):** WhatsApp `whatsmeow` (Read-Only watcher + Confirm-before-send) & scheduled CeLOE LMS module checker.
