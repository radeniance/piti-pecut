# PiNiance (Pecut Piti) v2

Personal, single-user proactive AI assistant combining a 24/7 **Golang Cloud Brain** (`backend/`), a Soft Minimalist **Vite + React + TypeScript PWA Dashboard** (`frontend/`), a native **Tauri v2 Windows Desktop Overlay** (`desktop/`), and a lightweight Python CLI fallback (`agent/`), powered by the deterministic 2D procedural `RadenianceRig` avatar and **Gemini Live (`gemini-live-1`)**.

Full specification: [prd.md](./prd.md)

---

## Architecture (Decoupled v2)

| Module | Stack | Role |
| :--- | :--- | :--- |
| `backend/` | Pure Golang 1.24 + `pgx/v5` + Supabase PostgreSQL | 24/7 Cloud Brain (default port `8090`): Google Calendar & Gmail OAuth2 watchers, Gemini (`gemini-helium`) urgency classifier & adaptive tone reply drafter, 3-tier escalation state machine, Telegram Bot inline buttons, Twilio Media Streams -> `gemini-live-1` PSTN bridge, ephemeral WebRTC token minting, and `delegate_to_antigravity` policy router. |
| `frontend/` | Vite + React 19 + TypeScript + Tailwind CSS v4 (PWA) | Soft Minimalist rounded dashboard & mobile PWA: live `RadenianceRig` avatar, Presence (`AWAY`/`OTW`/`HOME`), Kill Switch, persistent audio-only browser WebRTC Live Voice (`gemini-live-1` with **Hold-to-Talk** default + **Hands-Free** toggle), and mandatory Gmail Reply Draft confirmation gate. |
| `desktop/` | **Tauri v2 (Rust + WebView2 + React + TypeScript)** | Ultra-lightweight Windows desktop companion (~20-40 MB RAM): click-through Sakura Pink (`#EE6B98`) -> Sky Cyan (`#3EB4D4`) ambient screen border glow active ONLY while listening/speaking, Snap-to-Corner (`Alt+Click`) auto-hide `RadenianceRig`, global **Hold-to-Talk** (`Ctrl+Shift+Space`), System Tray menu, and native Rust Antigravity `ConversationService` delegation + security boundaries. |
| `agent/` | Python 3.13 (Optional CLI/STT fallback) | Lightweight local CLI & optional `faster-whisper` fallback daemon. |

---

## Quickstart (Local Dev Mode — Port `8090`)

### 1. Run PiNiance Brain (`backend/`)
```powershell
cd backend
Copy-Item .env.example .env
go run ./cmd/brain
```
Listens on `http://localhost:8090` (avoids Windows `8080` conflicts). Default dev secret is `dev-local-secret` across all modules (rotate before cloud deployment).

### 2. Run Soft Minimalist PWA Dashboard (`frontend/`)
```powershell
cd frontend
Copy-Item .env.example .env
npm install
npm run dev
```
Open `http://localhost:5173`. Click **Pengaturan** -> **Login Google** to connect Google Calendar & Gmail, or open **Live Voice** to talk directly with PiNiance via persistent audio-only `gemini-live-1` WebRTC.

### 3. Run Native Tauri v2 Desktop Overlay (`desktop/`)
- **Run compiled release binary directly:**
  ```powershell
  .\desktop\src-tauri\target\release\piniance-desktop.exe
  ```
- **Or run in Tauri dev mode:**
  ```powershell
  cd desktop
  npm run tauri dev
  ```
- **Controls:**
  - Hold **`Ctrl+Shift+Space`** from anywhere in Windows to light up the pink-cyan edge aura and speak (`Hold-to-Talk`, zero premature cutoffs during `"eeee..."` pauses, auto-suspends with 0 audio tokens when released).
  - Use the **System Tray icon** to switch between **Hold-to-Talk / Hands-Free**, toggle **Interactive / Click-Through**, or open the PWA Dashboard.
  - Hold **`Alt + Click`** on the corner character card to snap it to another corner (`Snap-to-Corner`).

---

## Production Setup Checklist (24/7 Cloud Brain)

1. **Supabase PostgreSQL (Free Tier):** Put your Postgres connection URI into `backend/.env` (`DATABASE_URL`). `backend/internal/db/migrations/001_init.sql` applies automatically (`bigint identity` PKs, partial indexes, RLS enabled on all tables).
2. **Google Cloud OAuth2 (Testing Mode, Free):** Enable Google Calendar API & Gmail API, add your personal Gmail as Test User, set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, and visit `http://localhost:8090/auth/google/login` once.
3. **Telegram Bot (Free):** Set `TELEGRAM_BOT_TOKEN` & `TELEGRAM_OWNER_CHAT_ID`. Commands: `/status`, `/mute`, `/unmute`, `/home`.
4. **Gemini API (`gemini-helium` & `gemini-live-1`):** Add `GEMINI_API_KEY` from Google AI Studio. `gemini-live-1` stays audio-only (never sees your screen) and delegates heavy laptop/browser work to local Antigravity (`ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN`).
5. **Twilio Voice (Outbound PSTN Escalation):** Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `USER_PHONE_NUMBER`, and your HTTPS `PUBLIC_BASE_URL`. Save the Twilio number as **PiNiance** (Starred/Favorite) on your phone.

---

## Verification Commands

```powershell
# Backend (Go)
cd backend; go vet ./...; go test -v ./...; go build -o bin/piniance-brain.exe ./cmd/brain

# Frontend PWA (TypeScript + Vite)
cd frontend; npm run build

# Desktop Overlay (Tauri v2 / Rust)
cd desktop; npm run build; cd src-tauri; cargo test; cargo build --release

# Python Agent (Fallback)
cd agent; python -m unittest discover -s tests -v
```
