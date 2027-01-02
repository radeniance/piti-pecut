import { useCallback, useEffect, useMemo, useState } from 'react';
import { DraftGatePanel } from './components/DraftGatePanel';
import {
  LiveCompanionStage,
  LiveQuotaTelemetryCard,
  LiveTranscriptPanel,
} from './components/LiveVoicePanel';
import { useLiveVoiceSession } from './hooks/useLiveVoiceSession';
import { brainApi, getApiConfig, saveApiConfig } from './lib/api';
import { isSoundEnabled, playNotificationChime, setSoundEnabled } from './lib/sound';
import type { AvatarMood, BrainStateResponse, PresenceState, TrackedItem } from './types';

type DesktopTab = 'overview' | 'transcript' | 'drafts';
type MobileTab = 'live' | 'agenda' | 'drafts' | 'settings';

const PRESENCE_META: Record<PresenceState, { label: string; caption: string }> = {
  AWAY: { label: 'Di Luar', caption: 'Siap memantau agenda penting dan mengingatkanmu, Bos.' },
  OTW: { label: 'OTW', caption: 'Status OTW aktif. Begitu sampai rumah, link Meet langsung kubuka.' },
  HOME: { label: 'Di Rumah', caption: 'Semua aman. Tahan badanku kapan aja butuh kontrol laptop atau ngobrol.' },
};

const VOICE_OPTIONS = [
  { id: 'Puck', label: 'Puck — Male Upbeat (Default)' },
  { id: 'Zubenelgenubi', label: 'Zubenelgenubi — Male Casual' },
  { id: 'Charon', label: 'Charon — Male Informative (Mentor)' },
  { id: 'Fenrir', label: 'Fenrir — Male Excitable' },
  { id: 'Orus', label: 'Orus — Male Firm (Mode Pecut)' },
];

export function App() {
  const [desktopTab, setDesktopTab] = useState<DesktopTab>(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'voice' || t === 'transcript') return 'transcript';
    if (t === 'drafts') return 'drafts';
    return 'overview';
  });
  const [mobileTab, setMobileTab] = useState<MobileTab>(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'overview' || t === 'agenda') return 'agenda';
    if (t === 'drafts') return 'drafts';
    if (t === 'settings') return 'settings';
    return 'live';
  });
  const [voiceItemId, setVoiceItemId] = useState<number>(() =>
    Number(new URLSearchParams(window.location.search).get('item') || '0'),
  );

  const [state, setState] = useState<BrainStateResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [error, setError] = useState('');
  const [lightMode, setLightMode] = useState(false);
  const [soundOn, setSoundOn] = useState(() => isSoundEnabled());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<{ title: string; subtitle: string } | null>(null);

  const initCfg = getApiConfig();
  const [cfgUrl, setCfgUrl] = useState(initCfg.baseUrl);
  const [cfgSecret, setCfgSecret] = useState(initCfg.secret);
  const [voiceChoice, setVoiceChoice] = useState('Puck');
  const [personaPrompt, setPersonaPrompt] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState('');

  const refresh = useCallback(async () => {
    try {
      const data = await brainApi.getState();
      setState(data);
      setVoiceChoice(data.settings.voice_name || 'Puck');
      setPersonaPrompt(data.settings.persona_prompt || '');
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    document.documentElement.classList.toggle('light', lightMode);
  }, [lightMode]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let retryTimer = 0;
    let toastTimer = 0;

    const connect = () => {
      try {
        ws = new WebSocket(brainApi.buildWebSocketUrl());
        ws.onopen = () => setWsConnected(true);
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as {
              type?: string;
              payload?: Record<string, unknown>;
            };
            if (msg.type === 'item_updated' && msg.payload) {
              const st = String(msg.payload.status || '');
              if (st === 'NOTIFYING' || st === 'ESCALATED_CALL') {
                playNotificationChime();
                setToast({
                  title: String(msg.payload.title || 'Agenda PiNiance'),
                  subtitle:
                    st === 'ESCALATED_CALL'
                      ? 'Eskalasi penuh! Segera cek agenda ini, Bos.'
                      : `Pengingat ke-${String(msg.payload.notif_count || 1)} masuk.`,
                });
                window.clearTimeout(toastTimer);
                toastTimer = window.setTimeout(() => setToast(null), 6500);
              }
            } else if (msg.type === 'antigravity_result' && msg.payload) {
              playNotificationChime();
              const ok = Boolean(msg.payload.ok);
              setToast({
                title: ok ? 'Antigravity Selesai' : 'Antigravity Gagal',
                subtitle: String(msg.payload.summary || msg.payload.task || ''),
              });
              window.clearTimeout(toastTimer);
              toastTimer = window.setTimeout(() => setToast(null), 8000);
            } else if (msg.type === 'skydive_result' && msg.payload) {
              playNotificationChime();
              const ok = Boolean(msg.payload.ok);
              setToast({
                title: ok ? 'SkyDive Selesai' : 'SkyDive Berhenti',
                subtitle: String(msg.payload.summary || msg.payload.goal || ''),
              });
              window.clearTimeout(toastTimer);
              toastTimer = window.setTimeout(() => setToast(null), 8000);
            } else if (msg.type === 'call_escalated') {
              playNotificationChime();
            }
          } catch {
            // Ignore malformed WS payloads
          }
          void refresh();
        };
        ws.onclose = () => {
          setWsConnected(false);
          if (!closed) retryTimer = window.setTimeout(connect, 3000);
        };
      } catch {
        setWsConnected(false);
      }
    };
    connect();

    return () => {
      closed = true;
      window.clearTimeout(retryTimer);
      window.clearTimeout(toastTimer);
      ws?.close();
    };
  }, [refresh]);

  const passiveAvatarMood: AvatarMood = useMemo(() => {
    if (!state) return 'thinking';
    if (state.items.some((i) => i.status === 'ESCALATED_CALL')) return 'pecut';
    if (state.settings.presence_state === 'OTW') return 'otw';
    if (state.items.some((i) => i.status === 'NOTIFYING')) return 'thinking';
    return 'idle';
  }, [state]);

  const activeVoiceItem: TrackedItem | undefined = useMemo(() => {
    if (!state) return undefined;
    if (voiceItemId) return state.items.find((i) => i.id === voiceItemId);
    return state.items[0];
  }, [state, voiceItemId]);

  const currentVoice = state?.settings.voice_name || 'Puck';

  // Single persistent Live Voice controller shared across Desktop & Mobile layouts
  const voice = useLiveVoiceSession({
    activeItem: activeVoiceItem,
    voiceName: currentVoice,
    liveQuota: state?.live_quota,
    onRefresh: () => void refresh(),
  });

  const setPresence = async (next: PresenceState) => {
    const res = await brainApi.setPresence(next);
    if (next === 'HOME' && res.active_meeting?.meeting_url) {
      window.open(res.active_meeting.meeting_url, '_blank', 'noopener');
    }
    void refresh();
  };

  const toggleMute = async () => {
    if (!state) return;
    await brainApi.setMute(!state.settings.is_muted);
    void refresh();
  };

  const toggleSound = () => {
    const next = !soundOn;
    setSoundOn(next);
    setSoundEnabled(next);
    if (next) playNotificationChime();
  };

  const handleSaveAllSettings = async (closeModal = true) => {
    setSavingSettings(true);
    setSettingsNotice('');
    saveApiConfig(cfgUrl, cfgSecret);
    try {
      await brainApi.setPersona(voiceChoice, personaPrompt);
      setSettingsNotice('Pengaturan tersimpan & tersinkron ke Brain.');
    } catch {
      setSettingsNotice('URL & Secret tersimpan lokal (Brain sedang offline).');
    } finally {
      setSavingSettings(false);
      if (closeModal) setSettingsOpen(false);
      void refresh();
      window.setTimeout(() => setSettingsNotice(''), 3000);
    }
  };

  const pendingDraftsCount = state?.drafts.filter((d) => d.status === 'PENDING_CONFIRM').length || 0;
  const activeItems = state?.items.filter((i) => !['CONFIRMED', 'DECLINED', 'EXPIRED'].includes(i.status)) || [];
  const presence = state?.settings.presence_state || 'AWAY';
  const laptopOnline = Boolean(state?.settings.laptop_online);

  const jumpToLiveForItem = (itemId: number) => {
    setVoiceItemId(itemId);
    setDesktopTab('transcript');
    setMobileTab('live');
  };

  const renderAgendaSection = (compact = false) => (
    <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Agenda Terpantau (Smart AI)</h2>
          <p className="text-xs text-[var(--muted)]">
            Deteksi otomatis agenda Google Calendar &amp; email penting tanpa tag manual
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="px-3 py-1.5 rounded-full text-xs bg-[var(--surface-soft)] text-[var(--muted)] hover:text-[var(--ink)] cursor-pointer shrink-0"
        >
          Segarkan
        </button>
      </div>

      {activeItems.length === 0 ? (
        <div className="rounded-2xl bg-[var(--surface-soft)] p-6 text-center space-y-3">
          <p className="text-sm font-medium">Semua agenda dan inbox lagi tenang, Bos</p>
          <p className="text-xs text-[var(--muted)] max-w-md mx-auto leading-relaxed">
            {state?.google_connected
              ? 'PiNiance lagi mantau Google Calendar & Gmail kamu secara otomatis di belakang layar.'
              : 'Hubungkan akun Google Calendar & Gmail kamu di Pengaturan supaya PiNiance mulai memantau otomatis.'}
          </p>
          {!state?.google_connected && (
            <a
              href={`${getApiConfig().baseUrl}/auth/google/login`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex px-4 py-2 rounded-full text-xs font-medium bg-[var(--pink)] text-white"
            >
              Hubungkan Google Sekarang
            </a>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {activeItems.map((item) => {
            const maxN = item.tier === 3 ? 1 : 3;
            return (
              <div
                key={item.id}
                className="rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] p-3.5 sm:p-4 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] bg-[var(--surface)] text-[var(--cyan)] font-medium capitalize">
                        {item.source}
                      </span>
                      <span className="text-sm font-semibold">{item.title}</span>
                    </div>
                    {item.summary && (
                      <p className="text-xs text-[var(--muted)] mt-1 line-clamp-2">{item.summary}</p>
                    )}
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                      item.status === 'ESCALATED_CALL'
                        ? 'bg-[var(--pink)] text-white'
                        : 'bg-[var(--surface)] text-[var(--muted)]'
                    }`}
                  >
                    {item.status === 'ESCALATED_CALL' ? 'Eskalasi Penuh' : `Notif ${item.notif_count}/${maxN}`}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5 sm:gap-2">
                  <button
                    type="button"
                    onClick={() => void brainApi.itemAction(item.id, 'confirm').then(refresh)}
                    className="px-3 py-1.5 rounded-full text-xs font-medium bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--ok)] cursor-pointer"
                  >
                    OK, Lihat
                  </button>
                  <button
                    type="button"
                    onClick={() => void brainApi.itemAction(item.id, 'otw').then(refresh)}
                    className="px-3 py-1.5 rounded-full text-xs font-medium bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--cyan)] cursor-pointer"
                  >
                    OTW
                  </button>
                  {!compact && (
                    <button
                      type="button"
                      onClick={() => void brainApi.itemAction(item.id, 'snooze').then(refresh)}
                      className="px-3 py-1.5 rounded-full text-xs font-medium bg-[var(--surface)] border border-[var(--border)] text-[var(--muted)] cursor-pointer"
                    >
                      Tunda 10m
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => jumpToLiveForItem(item.id)}
                    className="px-3.5 py-1.5 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer"
                  >
                    Ngobrol Live
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderActivitySection = () => (
    <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wider">
          Aktivitas &amp; Delegasi
        </h3>
        <span className="text-[11px] mono text-[var(--cyan)]">{wsConnected ? 'Live WS' : 'Offline'}</span>
      </div>
      {!state || state.logs.length === 0 ? (
        <p className="text-xs text-[var(--muted)]">Belum ada catatan aktivitas.</p>
      ) : (
        <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
          {state.logs.slice(0, 12).map((log) => (
            <div
              key={log.id}
              className="flex items-center justify-between gap-3 text-xs py-1.5 border-b border-[var(--border)] last:border-none"
            >
              <span className="truncate font-medium">{log.action.replace(/_/g, ' ')}</span>
              <span className="mono text-[var(--muted)] shrink-0">
                {new Date(log.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderSettingsForm = (isModal: boolean) => (
    <div className="space-y-4">
      {!isModal && (
        <div className="grid grid-cols-3 gap-2 text-xs">
          <button
            type="button"
            onClick={toggleSound}
            className="py-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] font-medium cursor-pointer"
          >
            {soundOn ? 'Chime On' : 'Chime Off'}
          </button>
          <button
            type="button"
            onClick={toggleMute}
            className={`py-2 rounded-2xl border font-medium cursor-pointer ${
              state?.settings.is_muted
                ? 'border-[var(--warn)] text-[var(--warn)] bg-[var(--surface-soft)]'
                : 'border-[var(--border)] bg-[var(--surface-soft)]'
            }`}
          >
            {state?.settings.is_muted ? 'Muted' : 'Pecut On'}
          </button>
          <button
            type="button"
            onClick={() => setLightMode((v) => !v)}
            className="py-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] font-medium cursor-pointer"
          >
            {lightMode ? 'Dark' : 'Light'}
          </button>
        </div>
      )}

      <div className="space-y-3 text-xs">
        <label className="block space-y-1.5">
          <span className="text-[var(--muted)]">Suara PiNiance (Male Presets)</span>
          <select
            value={voiceChoice}
            onChange={(e) => setVoiceChoice(e.target.value)}
            className="w-full px-4 py-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] text-[var(--ink)] outline-none focus:border-[var(--pink)]"
          >
            {VOICE_OPTIONS.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
        </label>

        <label className="block space-y-1.5">
          <span className="text-[var(--muted)]">Catatan Gaya Bahasa Tambahan (Opsional)</span>
          <textarea
            rows={3}
            value={personaPrompt}
            onChange={(e) => setPersonaPrompt(e.target.value)}
            placeholder="Default: gaya JARVIS, panggil Bos, aku/kamu, sesekali humor satire tipis sesuai konteks."
            className="w-full px-4 py-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] text-[var(--ink)] outline-none focus:border-[var(--pink)] leading-relaxed"
          />
        </label>

        <div className="pt-2 border-t border-[var(--border)] space-y-3">
          <label className="block space-y-1.5">
            <span className="text-[var(--muted)]">PiNiance Brain URL</span>
            <input
              value={cfgUrl}
              onChange={(e) => setCfgUrl(e.target.value)}
              className="w-full px-4 py-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] text-[var(--ink)] outline-none focus:border-[var(--pink)]"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-[var(--muted)]">API Secret (X-PiNiance-Secret)</span>
            <input
              type="password"
              value={cfgSecret}
              onChange={(e) => setCfgSecret(e.target.value)}
              className="w-full px-4 py-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] text-[var(--ink)] outline-none focus:border-[var(--pink)]"
            />
          </label>
        </div>
      </div>

      {settingsNotice && <div className="text-xs text-[var(--cyan)]">{settingsNotice}</div>}

      <div className="flex flex-wrap gap-2 pt-1">
        <button
          type="button"
          disabled={savingSettings}
          onClick={() => void handleSaveAllSettings(isModal)}
          className="flex-1 py-2.5 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer disabled:opacity-50"
        >
          {savingSettings ? 'Menyimpan...' : 'Simpan Pengaturan'}
        </button>
        <a
          href={`${cfgUrl.replace(/\/+$/, '')}/auth/google/login`}
          target="_blank"
          rel="noreferrer"
          className="px-4 py-2.5 rounded-full text-xs font-medium border border-[var(--border-strong)] bg-[var(--surface-soft)] inline-flex items-center"
        >
          Login Google
        </a>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen px-3.5 py-3.5 pb-24 md:px-6 md:py-7 md:pb-10">
      {/* Persistent hidden audio track for WebRTC voice output across all tabs */}
      <audio ref={voice.audioRef} autoPlay playsInline className="hidden" />

      {/* Floating Audio Notification Toast */}
      {toast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-32px)] max-w-md rounded-2xl border border-[var(--pink)] bg-[var(--surface)] px-4 py-3 shadow-2xl flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[var(--pink)]">PiNiance Alert</div>
            <div className="text-sm font-medium truncate">{toast.title}</div>
            <div className="text-xs text-[var(--muted)]">{toast.subtitle}</div>
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="px-3 py-1 rounded-full text-xs bg-[var(--surface-soft)] text-[var(--muted)] cursor-pointer shrink-0"
          >
            OK
          </button>
        </div>
      )}

      <div className="max-w-6xl mx-auto space-y-4 md:space-y-6">
        {/* ================================================================= */}
        {/* MOBILE COMPACT HEADER (< md)                                      */}
        {/* ================================================================= */}
        <header className="flex md:hidden items-center justify-between gap-2 pb-2 border-b border-[var(--border)]">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                voice.status === 'LIVE'
                  ? 'bg-[var(--pink)]'
                  : wsConnected
                    ? 'bg-[var(--cyan)]'
                    : 'bg-[var(--warn)]'
              }`}
            />
            <span className="text-sm font-semibold tracking-tight truncate">PiNiance</span>
            <span className="mono text-xs text-[var(--muted)] truncate">· {currentVoice}</span>
          </div>

          <div className="flex items-center gap-1.5 mono text-[11px] shrink-0">
            <span
              className={`px-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface)] ${
                voice.isLowQuota ? 'text-[var(--pink)] border-[var(--pink)]' : 'text-[var(--cyan)]'
              }`}
            >
              {voice.sessionsToday}/{voice.dailyLimit} RPD
            </span>
            <span
              className={`px-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface)] ${
                laptopOnline ? 'text-[var(--ok)]' : 'text-[var(--muted)]'
              }`}
            >
              {laptopOnline ? 'Laptop ON' : 'Standby'}
            </span>
          </div>
        </header>

        {/* ================================================================= */}
        {/* DESKTOP HEADER (>= md)                                            */}
        {/* ================================================================= */}
        <header className="hidden md:flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-2xl bg-[var(--pink)] flex items-center justify-center text-white font-bold text-sm shadow-xs">
              P
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight">PiNiance</h1>
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs border border-[var(--border)] bg-[var(--surface)] ${
                    wsConnected ? 'text-[var(--ok)]' : 'text-[var(--warn)]'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${wsConnected ? 'bg-[var(--ok)]' : 'bg-[var(--warn)]'}`}
                  />
                  {wsConnected ? `Live · ${currentVoice}` : 'Offline'}
                </span>
              </div>
              <p className="text-xs text-[var(--muted)]">Personal AI Jarvis Command Deck &amp; Laptop Control</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={toggleSound}
              className="px-3.5 py-2 rounded-full text-xs font-medium border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] hover:text-[var(--ink)] cursor-pointer"
            >
              {soundOn ? 'Chime On' : 'Chime Off'}
            </button>

            <button
              type="button"
              onClick={toggleMute}
              className={`px-3.5 py-2 rounded-full text-xs font-medium border transition-colors cursor-pointer ${
                state?.settings.is_muted
                  ? 'border-[var(--warn)] text-[var(--warn)] bg-[var(--surface)]'
                  : 'border-[var(--border)] text-[var(--ink)] bg-[var(--surface)] hover:border-[var(--border-strong)]'
              }`}
            >
              {state?.settings.is_muted ? 'Muted (Safe)' : 'Pecut Armed'}
            </button>

            <button
              type="button"
              onClick={() => setLightMode((v) => !v)}
              className="px-3.5 py-2 rounded-full text-xs font-medium border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] hover:text-[var(--ink)] cursor-pointer"
            >
              {lightMode ? 'Dark' : 'Light'}
            </button>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="px-3.5 py-2 rounded-full text-xs font-medium border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] hover:text-[var(--ink)] cursor-pointer"
            >
              Pengaturan
            </button>
          </div>
        </header>

        {/* Connection Error Banner */}
        {error && (
          <div className="rounded-2xl border border-[var(--err)] bg-[var(--surface)] px-4 py-3 text-xs text-[var(--err)] flex items-center justify-between gap-3">
            <span className="truncate">
              Brain belum terhubung ({error}). Pastikan server Go aktif di {getApiConfig().baseUrl}.
            </span>
            <button
              type="button"
              onClick={() => {
                setSettingsOpen(true);
                setMobileTab('settings');
              }}
              className="px-3 py-1 rounded-full border border-[var(--err)] shrink-0 cursor-pointer"
            >
              Pengaturan
            </button>
          </div>
        )}

        {/* ================================================================= */}
        {/* DESKTOP 2-COLUMN COMMAND DECK (>= md)                             */}
        {/* ================================================================= */}
        <div className="hidden md:grid md:grid-cols-12 gap-5 items-start">
          {/* Sticky Left Companion Rail */}
          <aside className="md:col-span-5 lg:col-span-4 md:sticky md:top-6 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-5">
            <LiveCompanionStage
              voice={voice}
              voiceName={currentVoice}
              fallbackMood={passiveAvatarMood}
              variant="desktop-rail"
              laptopOnline={laptopOnline}
            />

            {/* Presence Segmented Selector */}
            <div className="pt-4 border-t border-[var(--border)] space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--muted)] font-medium">Status Kehadiran</span>
                <span className="text-[var(--pink)] font-medium">{PRESENCE_META[presence].label}</span>
              </div>
              <div className="grid grid-cols-3 p-1 rounded-full bg-[var(--surface-soft)] border border-[var(--border)] text-xs">
                {(['AWAY', 'OTW', 'HOME'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => void setPresence(p)}
                    className={`py-1.5 rounded-full font-medium transition-colors cursor-pointer ${
                      presence === p
                        ? 'bg-[var(--surface)] text-[var(--ink)] shadow-xs'
                        : 'text-[var(--muted)] hover:text-[var(--ink)]'
                    }`}
                  >
                    {PRESENCE_META[p].label}
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-[var(--muted)] leading-relaxed">{PRESENCE_META[presence].caption}</p>
            </div>

            {/* Compact System Connectivity Footer */}
            <div className="pt-3 border-t border-[var(--border)] space-y-1.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-[var(--muted)]">Google Calendar &amp; Gmail</span>
                <span className={state?.google_connected ? 'text-[var(--ok)] font-medium' : 'text-[var(--warn)]'}>
                  {state?.google_connected ? 'Terhubung' : 'Belum Login'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--muted)]">Desktop Companion</span>
                <span className={laptopOnline ? 'text-[var(--ok)] font-medium' : 'text-[var(--muted)]'}>
                  {laptopOnline ? 'Online' : 'Standby'}
                </span>
              </div>
            </div>
          </aside>

          {/* Right Command Deck */}
          <main className="md:col-span-7 lg:col-span-8 space-y-5">
            {/* Live Token & Free-Tier Quota Telemetry always visible */}
            <LiveQuotaTelemetryCard voice={voice} />

            {/* Prominent Confirmation Gate Banner if triggered while viewing Overview/Drafts */}
            {voice.pendingConfirm && desktopTab !== 'transcript' && (
              <div className="rounded-3xl border border-[var(--pink)] bg-[#ee6b98]/10 p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--pink)]">
                    Konfirmasi Aksi Sensitif ({voice.pendingConfirm.toolName})
                  </div>
                  <p className="text-xs text-[var(--ink)] mt-0.5">{voice.pendingConfirm.label}</p>
                </div>
                <div className="flex gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void voice.resolvePendingConfirm(true)}
                    className="px-4 py-1.5 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer"
                  >
                    Ya, Eksekusi
                  </button>
                  <button
                    type="button"
                    onClick={() => void voice.resolvePendingConfirm(false)}
                    className="px-4 py-1.5 rounded-full text-xs font-medium border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--muted)] cursor-pointer"
                  >
                    Batal
                  </button>
                </div>
              </div>
            )}

            {/* Desktop Workspace Pill Switcher */}
            <nav className="inline-flex p-1 rounded-full bg-[var(--surface)] border border-[var(--border)] gap-1">
              {(
                [
                  ['overview', 'Overview'],
                  ['transcript', voice.status === 'LIVE' ? 'Live Transcript · ON' : 'Live Transcript'],
                  ['drafts', pendingDraftsCount > 0 ? `Drafts (${pendingDraftsCount})` : 'Drafts'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDesktopTab(key)}
                  className={`px-4 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer ${
                    desktopTab === key
                      ? 'bg-[var(--pink)] text-white shadow-xs'
                      : 'text-[var(--muted)] hover:text-[var(--ink)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </nav>

            {desktopTab === 'overview' && (
              <div className="space-y-5">
                {renderAgendaSection(false)}
                {renderActivitySection()}
              </div>
            )}

            {desktopTab === 'transcript' && (
              <LiveTranscriptPanel voice={voice} activeItem={activeVoiceItem} voiceName={currentVoice} />
            )}

            {desktopTab === 'drafts' && (
              <DraftGatePanel
                items={state?.items || []}
                drafts={state?.drafts || []}
                onRefresh={() => void refresh()}
              />
            )}
          </main>
        </div>

        {/* ================================================================= */}
        {/* MOBILE ONE-HANDED PWA LAYOUT (< md)                               */}
        {/* ================================================================= */}
        <div className="md:hidden space-y-4">
          {mobileTab === 'live' && (
            <div className="space-y-4">
              {voice.isLowQuota && (
                <div className="rounded-2xl px-3.5 py-2.5 text-xs font-medium bg-[var(--pink)]/15 border border-[var(--pink)] text-[var(--pink)]">
                  {voice.quotaErrorBanner ||
                    `Whop whop! Kuota hampir penuh (${voice.ctxPct}% konteks · ${voice.sessionsToday}/${voice.dailyLimit} RPD), Bos!`}
                </div>
              )}

              {voice.pendingConfirm && (
                <div className="rounded-2xl p-4 bg-[var(--surface)] border border-[var(--pink)] space-y-2.5">
                  <div className="text-xs font-semibold text-[var(--pink)]">
                    Konfirmasi Aksi ({voice.pendingConfirm.toolName})
                  </div>
                  <p className="text-xs text-[var(--ink)]">{voice.pendingConfirm.label}</p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void voice.resolvePendingConfirm(true)}
                      className="flex-1 py-2 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer"
                    >
                      Ya, Eksekusi
                    </button>
                    <button
                      type="button"
                      onClick={() => void voice.resolvePendingConfirm(false)}
                      className="flex-1 py-2 rounded-full text-xs font-medium border border-[var(--border-strong)] text-[var(--muted)] cursor-pointer"
                    >
                      Batal
                    </button>
                  </div>
                </div>
              )}

              {/* One-Handed Body-as-Hold-to-Talk Hero Card */}
              <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5">
                <LiveCompanionStage
                  voice={voice}
                  voiceName={currentVoice}
                  fallbackMood={passiveAvatarMood}
                  variant="mobile-hero"
                  laptopOnline={laptopOnline}
                />
              </div>

              {voice.errorMsg && (
                <div className="rounded-2xl px-4 py-3 text-xs bg-[var(--surface)] border border-[var(--err)] text-[var(--err)]">
                  {voice.errorMsg}
                </div>
              )}

              {/* Compact Mobile Transcript Feed */}
              <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold">Transkrip Terbaru</span>
                  <span className="mono text-[11px] text-[var(--muted)]">
                    In {voice.usage.inputTokens.toLocaleString()} tok
                  </span>
                </div>
                <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                  {voice.transcript.slice(-6).map((entry, idx) => (
                    <div
                      key={idx}
                      className={`rounded-2xl px-3 py-2 text-xs leading-relaxed ${
                        entry.speaker === 'Bos'
                          ? 'bg-[var(--surface-soft)] ml-6'
                          : entry.speaker === 'PiNiance'
                            ? 'bg-[var(--surface-soft)] border border-[var(--border)] mr-6'
                            : 'text-[var(--muted)] px-1 py-0.5'
                      }`}
                    >
                      {entry.speaker !== 'System' && (
                        <span
                          className={`font-semibold mr-1.5 ${
                            entry.speaker === 'PiNiance' ? 'text-[var(--pink)]' : 'text-[var(--cyan)]'
                          }`}
                        >
                          {entry.speaker}:
                        </span>
                      )}
                      {entry.text}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {mobileTab === 'agenda' && (
            <div className="space-y-4">
              {/* Mobile Presence Switcher */}
              <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold">Status Kehadiran</span>
                  <span className="text-[var(--pink)] font-medium">{PRESENCE_META[presence].label}</span>
                </div>
                <div className="grid grid-cols-3 p-1 rounded-full bg-[var(--surface-soft)] border border-[var(--border)] text-xs">
                  {(['AWAY', 'OTW', 'HOME'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => void setPresence(p)}
                      className={`py-1.5 rounded-full font-medium transition-colors cursor-pointer ${
                        presence === p
                          ? 'bg-[var(--surface)] text-[var(--ink)] shadow-xs'
                          : 'text-[var(--muted)]'
                      }`}
                    >
                      {PRESENCE_META[p].label}
                    </button>
                  ))}
                </div>
              </div>

              {renderAgendaSection(true)}
              {renderActivitySection()}
            </div>
          )}

          {mobileTab === 'drafts' && (
            <DraftGatePanel
              items={state?.items || []}
              drafts={state?.drafts || []}
              onRefresh={() => void refresh()}
            />
          )}

          {mobileTab === 'settings' && (
            <div className="space-y-4">
              <LiveQuotaTelemetryCard voice={voice} />
              <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
                <h2 className="text-sm font-semibold">Pengaturan &amp; Suara PiNiance</h2>
                {renderSettingsForm(false)}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ================================================================= */}
      {/* MOBILE FIXED BOTTOM NAVIGATION BAR (< md)                         */}
      {/* ================================================================= */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-40 border-t border-[var(--border-strong)] bg-[var(--surface)]/95 backdrop-blur-md grid grid-cols-4 pb-[env(safe-area-inset-bottom)]">
        {(
          [
            ['live', 'Live', voice.status === 'LIVE'],
            ['agenda', 'Agenda', activeItems.length > 0],
            ['drafts', pendingDraftsCount > 0 ? `Drafts (${pendingDraftsCount})` : 'Drafts', pendingDraftsCount > 0],
            ['settings', 'Setting', false],
          ] as const
        ).map(([key, label, dot]) => {
          const active = mobileTab === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setMobileTab(key)}
              className={`relative py-3 text-xs font-medium flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-colors ${
                active
                  ? 'text-[var(--pink)] border-t-2 border-[var(--pink)] -mt-[1px]'
                  : 'text-[var(--muted)]'
              }`}
            >
              <span className="inline-flex items-center gap-1">
                {label}
                {dot && !active && <span className="w-1.5 h-1.5 rounded-full bg-[var(--cyan)]" />}
              </span>
            </button>
          );
        })}
      </nav>

      {/* ================================================================= */}
      {/* DESKTOP SETTINGS MODAL (>= md)                                    */}
      {/* ================================================================= */}
      {settingsOpen && (
        <div className="hidden md:flex fixed inset-0 z-50 bg-black/50 backdrop-blur-xs items-center justify-center p-4">
          <div className="w-full max-w-md rounded-3xl border border-[var(--border-strong)] bg-[var(--surface)] p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">Pengaturan &amp; Suara PiNiance</h2>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="px-3 py-1 rounded-full text-xs bg-[var(--surface-soft)] text-[var(--muted)] cursor-pointer"
              >
                Tutup
              </button>
            </div>
            {renderSettingsForm(true)}
          </div>
        </div>
      )}
    </div>
  );
}
