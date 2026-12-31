import { useCallback, useEffect, useMemo, useState } from 'react';
import { DraftGatePanel } from './components/DraftGatePanel';
import { LiveVoicePanel } from './components/LiveVoicePanel';
import { RadenianceAvatar } from './components/RadenianceAvatar';
import { brainApi, getApiConfig, saveApiConfig } from './lib/api';
import { isSoundEnabled, playNotificationChime, setSoundEnabled } from './lib/sound';
import type { AvatarMood, BrainStateResponse, PresenceState, TrackedItem } from './types';

type TabKey = 'overview' | 'voice' | 'drafts';

const PRESENCE_META: Record<PresenceState, { label: string; caption: string }> = {
  AWAY: { label: 'Di Luar', caption: 'Siap memantau agenda penting dan mengingatkanmu, Bos.' },
  OTW: { label: 'OTW Pulang', caption: 'Status OTW aktif. Begitu sampai rumah, link Meet langsung kubuka.' },
  HOME: { label: 'Di Rumah', caption: 'Semua aman. Tahan badanku di tab Live Voice kapan aja butuh bantuan.' },
};

const VOICE_OPTIONS = [
  { id: 'Puck', label: 'Puck — Male Upbeat (Default)' },
  { id: 'Zubenelgenubi', label: 'Zubenelgenubi — Male Casual' },
  { id: 'Charon', label: 'Charon — Male Informative (Mentor)' },
  { id: 'Fenrir', label: 'Fenrir — Male Excitable' },
  { id: 'Orus', label: 'Orus — Male Firm (Mode Pecut)' },
];

export function App() {
  const [tab, setTab] = useState<TabKey>(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    return t === 'voice' || t === 'drafts' ? t : 'overview';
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

  const avatarMood: AvatarMood = useMemo(() => {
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

  const handleSaveAllSettings = async () => {
    setSavingSettings(true);
    saveApiConfig(cfgUrl, cfgSecret);
    try {
      await brainApi.setPersona(voiceChoice, personaPrompt);
    } catch {
      // Keep saved API URL/Secret even if backend is currently offline
    } finally {
      setSavingSettings(false);
      setSettingsOpen(false);
      void refresh();
    }
  };

  const pendingDraftsCount = state?.drafts.filter((d) => d.status === 'PENDING_CONFIRM').length || 0;
  const activeItems = state?.items.filter((i) => !['CONFIRMED', 'DECLINED', 'EXPIRED'].includes(i.status)) || [];
  const presence = state?.settings.presence_state || 'AWAY';
  const currentVoice = state?.settings.voice_name || 'Puck';

  return (
    <div className="min-h-screen px-4 py-5 sm:px-6 sm:py-8">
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

      <div className="max-w-5xl mx-auto space-y-6">
        {/* Soft Minimalist Header */}
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-2xl bg-gradient-to-br from-[#ee6b98] to-[#3eb4d4] flex items-center justify-center text-white font-bold text-sm shadow-sm">
              P
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight">PiNiance</h1>
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs ${
                    wsConnected
                      ? 'bg-[var(--surface)] text-[var(--ok)] border border-[var(--border)]'
                      : 'bg-[var(--surface)] text-[var(--warn)] border border-[var(--border)]'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      wsConnected ? 'bg-[var(--ok)]' : 'bg-[var(--warn)]'
                    }`}
                  />
                  {wsConnected ? `Live · ${currentVoice}` : 'Offline'}
                </span>
              </div>
              <p className="text-xs text-[var(--muted)]">Personal AI Companion &amp; Laptop Control</p>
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

        {/* Pill Navigation */}
        <nav className="inline-flex p-1 rounded-full bg-[var(--surface)] border border-[var(--border)] gap-1 overflow-x-auto max-w-full">
          {(
            [
              ['overview', 'Ringkasan'],
              ['voice', 'Live Voice'],
              ['drafts', pendingDraftsCount > 0 ? `Draf Balasan (${pendingDraftsCount})` : 'Draf Balasan'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`px-4 py-1.5 rounded-full text-xs font-medium transition-all whitespace-nowrap cursor-pointer ${
                tab === key
                  ? 'bg-[var(--pink)] text-white shadow-xs'
                  : 'text-[var(--muted)] hover:text-[var(--ink)]'
              }`}
            >
              {label}
            </button>
          ))}
        </nav>

        {error && (
          <div className="rounded-2xl border border-[var(--err)] bg-[var(--surface)] px-4 py-3 text-xs text-[var(--err)] flex items-center justify-between gap-3">
            <span>Brain belum terhubung ({error}). Pastikan server Go aktif di {getApiConfig().baseUrl}.</span>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="px-3 py-1 rounded-full border border-[var(--err)] shrink-0 cursor-pointer"
            >
              Cek Pengaturan
            </button>
          </div>
        )}

        {/* TAB 1: OVERVIEW */}
        {tab === 'overview' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col justify-between gap-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--muted)]">Status Pendamping</span>
                <span className="px-2.5 py-0.5 rounded-full text-xs bg-[var(--surface-soft)] text-[var(--pink)] font-medium">
                  {PRESENCE_META[presence].label}
                </span>
              </div>

              <RadenianceAvatar
                mood={avatarMood}
                auraActive={avatarMood === 'pecut' || avatarMood === 'otw'}
              />

              <div className="space-y-4">
                <p className="text-xs text-[var(--muted)] text-center leading-relaxed">
                  {PRESENCE_META[presence].caption}
                </p>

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
                      {p}
                    </button>
                  ))}
                </div>

                <div className="pt-2 border-t border-[var(--border)] space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--muted)]">Desktop Companion</span>
                    <span className={state?.settings.laptop_online ? 'text-[var(--ok)] font-medium' : 'text-[var(--muted)]'}>
                      {state?.settings.laptop_online ? 'Online' : 'Standby'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--muted)]">Google Calendar &amp; Gmail</span>
                    <span className={state?.google_connected ? 'text-[var(--ok)] font-medium' : 'text-[var(--warn)]'}>
                      {state?.google_connected ? 'Terhubung' : 'Belum Login'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--muted)]">Suara Aktif</span>
                    <span className="text-[var(--cyan)] font-medium">{currentVoice}</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="lg:col-span-8 space-y-5">
              <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-semibold">Agenda &amp; Pesan Dipantau</h2>
                    <p className="text-xs text-[var(--muted)]">
                      Otomatis masuk dari tag [PECUT], link Meet/Zoom, dan email penting Gmail
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void refresh()}
                    className="px-3 py-1.5 rounded-full text-xs bg-[var(--surface-soft)] text-[var(--muted)] hover:text-[var(--ink)] cursor-pointer"
                  >
                    Segarkan
                  </button>
                </div>

                {activeItems.length === 0 ? (
                  <div className="rounded-2xl bg-[var(--surface-soft)] p-7 text-center space-y-3">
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
                          className="rounded-2xl border border-[var(--border)] bg-[var(--surface-soft)] p-4 space-y-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="px-2.5 py-0.5 rounded-full text-xs bg-[var(--surface)] text-[var(--cyan)] font-medium capitalize">
                                  {item.source}
                                </span>
                                <span className="text-sm font-semibold">{item.title}</span>
                              </div>
                              {item.summary && (
                                <p className="text-xs text-[var(--muted)] mt-1 line-clamp-2">{item.summary}</p>
                              )}
                            </div>
                            <span
                              className={`px-3 py-1 rounded-full text-xs font-medium shrink-0 ${
                                item.status === 'ESCALATED_CALL'
                                  ? 'bg-[var(--pink)] text-white'
                                  : 'bg-[var(--surface)] text-[var(--muted)]'
                              }`}
                            >
                              {item.status === 'ESCALATED_CALL'
                                ? 'Eskalasi Penuh'
                                : `Notif ${item.notif_count}/${maxN}`}
                            </span>
                          </div>

                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => void brainApi.itemAction(item.id, 'confirm').then(refresh)}
                              className="px-3.5 py-1.5 rounded-full text-xs font-medium bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--ok)] cursor-pointer"
                            >
                              OK, Lihat
                            </button>
                            <button
                              type="button"
                              onClick={() => void brainApi.itemAction(item.id, 'otw').then(refresh)}
                              className="px-3.5 py-1.5 rounded-full text-xs font-medium bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--cyan)] cursor-pointer"
                            >
                              OTW
                            </button>
                            <button
                              type="button"
                              onClick={() => void brainApi.itemAction(item.id, 'snooze').then(refresh)}
                              className="px-3.5 py-1.5 rounded-full text-xs font-medium bg-[var(--surface)] border border-[var(--border)] text-[var(--muted)] cursor-pointer"
                            >
                              Tunda 10m
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setVoiceItemId(item.id);
                                setTab('voice');
                              }}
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

              <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
                <h3 className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wider">
                  Aktivitas Terbaru
                </h3>
                {(!state || state.logs.length === 0) ? (
                  <p className="text-xs text-[var(--muted)]">Belum ada catatan aktivitas.</p>
                ) : (
                  <div className="space-y-2 max-h-44 overflow-y-auto pr-1">
                    {state.logs.slice(0, 10).map((log) => (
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
            </div>
          </div>
        )}

        {/* TAB 2: LIVE VOICE */}
        {tab === 'voice' && (
          <LiveVoicePanel
            activeItem={activeVoiceItem}
            voiceName={currentVoice}
            liveQuota={state?.live_quota}
            onRefresh={() => void refresh()}
          />
        )}

        {/* TAB 3: REPLY DRAFTS */}
        {tab === 'drafts' && (
          <DraftGatePanel
            items={state?.items || []}
            drafts={state?.drafts || []}
            onRefresh={() => void refresh()}
          />
        )}
      </div>

      {/* Settings & Voice/Persona Studio Modal */}
      {settingsOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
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

            <div className="flex flex-wrap gap-2 pt-2">
              <button
                type="button"
                disabled={savingSettings}
                onClick={() => void handleSaveAllSettings()}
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
        </div>
      )}
    </div>
  );
}
