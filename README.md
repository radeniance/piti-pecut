# PiNiance (Pecut Piti)

Personal, single-user proactive AI assistant combining a 24/7 **Golang Cloud Brain** (`backend/`), a decoupled **Vite + React + TypeScript PWA Dashboard** (`frontend/`), and a local **Windows Laptop Agent** (`agent/`) powered by the deterministic 2D procedural `RadenianceRig` avatar and **Gemini Live (`gemini-live-1`)**.

Full specification: [prd.md](./prd.md)

---

## Architecture (Decoupled)

| Module | Stack | Role |
| :--- | :--- | :--- |
| `backend/` | Pure Golang 1.24 + `pgx/v5` + Supabase PostgreSQL | 24/7 Cloud Brain: Google Calendar & Gmail OAuth2 watchers, Gemini (`gemini-helium`) urgency classifier & adaptive tone reply drafter, 3-tier escalation state machine, Telegram Bot inline buttons, Twilio Media Streams -> `gemini-live-1` PSTN bridge, ephemeral WebRTC token minting, REST & WebSocket API. |
| `frontend/` | Vite + React 19 + TypeScript + Tailwind CSS v4 (PWA) | Decoupled dashboard & mobile PWA: live `RadenianceRig` Canvas avatar, Presence (`AWAY`/`OTW`/`HOME`), Kill Switch, Quick Test Item simulator, zero-cost browser WebRTC Live Voice (`gemini-live-1`), and mandatory Gmail Reply Draft confirmation gate. |
| `agent/` | Python 3.13 (Windows / RTX 2050) | Local daemon: `"Oy PiNiance"` wake word + `Ctrl+Shift+P` fallback hotkey, local `faster-whisper` STT (`Rp0` tokens), Auto-Hide `RadenianceRig` Corner HUD, WebSocket sync with Brain (`OTW -> HOME` auto-open Meet), security boundary guardrails, and Antigravity `ConversationService` bridge. |

---

## Quickstart (Local Dev Mode — Zero External Accounts Needed)

### 1. Run PiNiance Brain (`backend/`)
```powershell
cd backend
Copy-Item .env.example .env
go run ./cmd/brain
```
Without `DATABASE_URL`, the Brain boots in thread-safe **in-memory dev mode** on `http://localhost:8080`.

### 2. Run PiNiance PWA Dashboard (`frontend/`)
```powershell
cd frontend
Copy-Item .env.example .env
npm install
npm run dev
```
Open `http://localhost:5173`. You can add a test Calendar/Gmail item, click `+ SIM TICK` to watch the 3-Tier Escalation ladder and `RadenianceRig` react in real time, and test the Adaptive Draft Reply confirmation gate.

### 3. Run Windows Laptop Agent (`agent/`)
```powershell
cd agent
Copy-Item .env.example .env
python -m piniance_agent.main
```
- Open the Auto-Hide Corner HUD at `http://127.0.0.1:8765`.
- Type `"Oy PiNiance, dah nyampe!"` in the console (or install `pip install -r requirements.txt` to enable local GPU `faster-whisper` + `Ctrl+Shift+P` hotkey).

---

## Production Setup Checklist (When Ready for 24/7 Cloud)

1. **Supabase PostgreSQL (Free Tier):** Put your Postgres connection URI into `backend/.env` (`DATABASE_URL`). On startup, `backend/internal/db/migrations/001_init.sql` applies automatically (including `bigint identity` PKs, partial indexes, and Row Level Security enabled on all tables).
2. **Google Cloud OAuth2 (Testing Mode, Free):**
   - Enable **Google Calendar API** and **Gmail API**.
   - Configure OAuth Consent Screen in **Testing** mode and add your personal Gmail as a Test User.
   - Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URL`, then open `http://localhost:8080/auth/google/login` once to persist your refresh token.
3. **Telegram Bot (Free):** Create a bot via `@BotFather`, set `TELEGRAM_BOT_TOKEN` and your numeric `TELEGRAM_OWNER_CHAT_ID`. Commands: `/status`, `/mute`, `/unmute`, `/home`.
4. **Gemini API (`gemini-helium` & `gemini-live-1`):** Add `GEMINI_API_KEY` from Google AI Studio to enable AI email triage, adaptive reply drafting, and zero-cost PWA WebRTC Live Voice.
5. **Twilio Voice (Outbound PSTN Escalation):** Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `USER_PHONE_NUMBER`, and a public HTTPS `PUBLIC_BASE_URL` (VPS/Cloudflare Tunnel). Save your Twilio number in your phone contacts as **PiNiance** (Starred/Favorite) with the `annoyed + anger` avatar so calls ring through Gym DND.

---

## Running Verification Tests

```powershell
# Backend (Go)
cd backend; go vet ./...; go test -v ./...; go build ./cmd/brain

# Frontend (TypeScript + Vite)
cd frontend; npm run build

# Laptop Agent (Python)
cd agent; python -m unittest discover -s tests -v
```
