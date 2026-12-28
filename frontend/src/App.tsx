import { useCallback, useEffect, useMemo, useState } from 'react';
import { DraftGatePanel } from './components/DraftGatePanel';
import { LiveVoicePanel } from './components/LiveVoicePanel';
import { RadenianceAvatar } from './components/RadenianceAvatar';
import { brainApi, getApiConfig, saveApiConfig } from './lib/api';
import type { AvatarMood, BrainStateResponse, PresenceState, TrackedItem } from './types';

type TabKey = 'brain' | 'voice' | 'drafts';

export function App() {
  const [tab, setTab] = useState<TabKey>(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    return t === 'voice' || t === 'drafts' ? t : 'brain';
  });
  const [voiceItemId, setVoiceItemId] = useState<number>(() => {
    return Number(new URLSearchParams(window.location.search).get('item') || '0');
  });

  const [state, setState] = useState<BrainStateResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [error, setError] = useState('');
  const [lightMode, setLightMode] = useState(false);
  const [showConfig, setShowConfig] = useState(false);

  const initCfg = getApiConfig();
  const [cfgUrl, setCfgUrl] = useState(initCfg.baseUrl);
  const [cfgSecret, setCfgSecret] = useState(initCfg.secret);

  // Quick manual test item creator
  const [newTitle, setNewTitle] = useState('[PECUT] Sync Proyek ERP');
  const [newSource, setNewSource] = useState<'calendar' | 'gmail'>('calendar');
  const [newTier, setNewTier] = useState<1 | 2 | 3>(1);
  const [newSender, setNewSender] = useState('dosen.erp@telkomuniversity.ac.id');
  const [newMeetUrl, setNewMeetUrl] = useState('https://meet.google.com/erp-sync');

  const refresh = useCallback(async () => {
    try {
      const data = await brainApi.getState();
      setState(data);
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

  // Real-time WebSocket subscription to PiNiance Brain
  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let timer = 0;

    const connect = () => {
      try {
        ws = new WebSocket(brainApi.buildWebSocketUrl());
        ws.onopen = () => setWsConnected(true);
        ws.onmessage = () => {
          void refresh();
        };
        ws.onclose = () => {
          setWsConnected(false);
          if (!closed) {
            timer = window.setTimeout(connect, 3000);
          }
        };
      } catch {
        setWsConnected(false);
      }
    };
    connect();

    return () => {
      closed = true;
      window.clearTimeout(timer);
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

  const cyclePresence = async () => {
    if (!state) return;
    const order: PresenceState[] = ['AWAY', 'OTW', 'HOME'];
    const next = order[(order.indexOf(state.settings.presence_state) + 1) % order.length];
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

  const handleCreateItem = async () => {
    if (!newTitle.trim()) return;
    await brainApi.createItem({
      source: newSource,
      title: newTitle.trim(),
      summary: 'Created from PiNiance Dashboard',
      meeting_url: newSource === 'calendar' ? newMeetUrl.trim() : undefined,
      sender_email: newSource === 'gmail' ? newSender.trim() : undefined,
      tier: newTier,
    });
    void refresh();
  };

  const handleSaveConfig = () => {
    saveApiConfig(cfgUrl, cfgSecret);
    setShowConfig(false);
    void refresh();
  };

  return (
    <div className="min-h-screen p-3 sm:p-5">
      <div className="max-w-6xl mx-auto space-y-4">
        {/* Top Architectural Telemetry Bar */}
        <header className="border border-[var(--border)] bg-[var(--surface)] p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-2.5 h-2.5 bg-[var(--accent)]" />
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-sm sm:text-base font-semibold tracking-tight mono">
                    PINIANCE // PECUT PITI
                  </h1>
                  <span
                    className={`text-xs mono px-1.5 py-0.5 border ${
                      wsConnected
                        ? 'border-[var(--ok)] text-[var(--ok)]'
                        : 'border-[var(--warn)] text-[var(--warn)]'
                    }`}
                  >
                    {wsConnected ? 'WS LIVE' : 'OFFLINE'}
                  </span>
                </div>
                <p className="text-xs text-[var(--muted)]">
                  Decoupled PWA Dashboard &middot; Go Cloud Brain + RadenianceRig
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs mono">
              <button
                type="button"
                onClick={cyclePresence}
                className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)] hover:border-[var(--accent)] cursor-pointer"
              >
                STATE:{' '}
                <span className="text-[var(--accent)] font-semibold">
                  {state?.settings.presence_state || '...'}
                </span>
              </button>
              <button
                type="button"
                onClick={toggleMute}
                className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)] hover:border-[var(--accent)] cursor-pointer"
              >
                KILL SWITCH:{' '}
                <span
                  className={
                    state?.settings.is_muted
                      ? 'text-[var(--warn)] font-semibold'
                      : 'text-[var(--ok)] font-semibold'
                  }
                >
                  {state?.settings.is_muted ? 'MUTED' : 'ARMED'}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setLightMode((v) => !v)}
                className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)] cursor-pointer"
              >
                {lightMode ? 'DARK' : 'LIGHT'}
              </button>
              <button
                type="button"
                onClick={() => setShowConfig((v) => !v)}
                className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)] cursor-pointer"
              >
                CONFIG
              </button>
            </div>
          </div>

          {showConfig && (
            <div className="mt-3 pt-3 border-t border-[var(--border)] grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs mono">
              <input
                value={cfgUrl}
                onChange={(e) => setCfgUrl(e.target.value)}
                placeholder="Brain API URL (e.g. http://localhost:8080)"
                className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)]"
              />
              <input
                type="password"
                value={cfgSecret}
                onChange={(e) => setCfgSecret(e.target.value)}
                placeholder="X-PiNiance-Secret"
                className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)]"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleSaveConfig}
                  className="px-3 py-1.5 bg-[var(--accent)] text-white cursor-pointer"
                >
                  SAVE &amp; RECONNECT
                </button>
                <a
                  href={`${getApiConfig().baseUrl}/auth/google/login`}
                  target="_blank"
                  rel="noreferrer"
                  className="px-3 py-1.5 border border-[var(--border)] bg-[var(--bg)] inline-flex items-center"
                >
                  CONNECT GOOGLE
                </a>
              </div>
            </div>
          )}

          <nav className="mt-3 pt-3 border-t border-[var(--border)] flex gap-2 overflow-x-auto whitespace-nowrap">
            {(
              [
                ['brain', '01 / BRAIN & ESCALATION'],
                ['voice', '02 / LIVE VOICE (WEBRTC)'],
                ['drafts', `03 / REPLY DRAFTS (${state?.drafts.filter((d) => d.status === 'PENDING_CONFIRM').length || 0})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`px-3 py-1.5 text-xs mono border cursor-pointer ${
                  tab === key
                    ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                    : 'border-[var(--border)] bg-[var(--bg)] text-[var(--muted)]'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>
        </header>

        {error && (
          <div className="border border-[var(--err)] bg-[var(--surface)] px-3 py-2 text-xs mono text-[var(--err)]">
            Brain API unreachable: {error} (Pastikan backend Go jalan di {getApiConfig().baseUrl})
          </div>
        )}

        {/* TAB 1: BRAIN DASHBOARD */}
        {tab === 'brain' && (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
            <div className="md:col-span-4 border border-[var(--border)] bg-[var(--surface)] flex flex-col">
              <div className="px-3 py-2 border-b border-[var(--border)] flex justify-between text-xs mono">
                <span className="text-[var(--muted)]">RADENIANCE_RIG</span>
                <span className="text-[var(--accent)] font-semibold">{avatarMood.toUpperCase()}</span>
              </div>
              <div className="p-3 flex-1 flex items-center justify-center">
                <RadenianceAvatar mood={avatarMood} />
              </div>
              <div className="p-3 border-t border-[var(--border)] text-xs mono space-y-1">
                <div className="flex justify-between">
                  <span className="text-[var(--muted)]">LAPTOP AGENT</span>
                  <span className={state?.settings.laptop_online ? 'text-[var(--ok)]' : 'text-[var(--muted)]'}>
                    {state?.settings.laptop_online ? 'ONLINE' : 'OFFLINE'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[var(--muted)]">GOOGLE OAUTH</span>
                  <span>{state?.google_connected ? 'CONNECTED' : 'NOT LINKED'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[var(--muted)]">QUIET HOURS</span>
                  <span>
                    {state?.settings.quiet_hours_start || '23:00'}-{state?.settings.quiet_hours_end || '06:00'} WIB
                  </span>
                </div>
              </div>
            </div>

            <div className="md:col-span-8 space-y-4">
              {/* Quick Test Item Injector */}
              <div className="border border-[var(--border)] bg-[var(--surface)] p-3 sm:p-4 space-y-2.5">
                <div className="text-xs mono text-[var(--muted)]">QUICK TEST ITEM (SIMULATE CALENDAR / GMAIL)</div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs mono">
                  <select
                    value={newSource}
                    onChange={(e) => setNewSource(e.target.value as 'calendar' | 'gmail')}
                    className="px-2 py-1.5 border border-[var(--border)] bg-[var(--bg)]"
                  >
                    <option value="calendar">CALENDAR</option>
                    <option value="gmail">GMAIL</option>
                  </select>
                  <select
                    value={newTier}
                    onChange={(e) => setNewTier(Number(e.target.value) as 1 | 2 | 3)}
                    className="px-2 py-1.5 border border-[var(--border)] bg-[var(--bg)]"
                  >
                    <option value={1}>TIER 1 (3x / 10m)</option>
                    <option value={2}>TIER 2 (3x / 5m)</option>
                    <option value={3}>TIER 3 (1x / 5m)</option>
                  </select>
                  <input
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="Event or email title"
                    className="sm:col-span-2 px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)]"
                  />
                </div>
                <div className="flex flex-wrap gap-2 text-xs mono">
                  {newSource === 'calendar' ? (
                    <input
                      value={newMeetUrl}
                      onChange={(e) => setNewMeetUrl(e.target.value)}
                      placeholder="https://meet.google.com/..."
                      className="flex-1 px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)]"
                    />
                  ) : (
                    <input
                      value={newSender}
                      onChange={(e) => setNewSender(e.target.value)}
                      placeholder="sender@telkomuniversity.ac.id"
                      className="flex-1 px-2.5 py-1.5 border border-[var(--border)] bg-[var(--bg)]"
                    />
                  )}
                  <button
                    type="button"
                    onClick={handleCreateItem}
                    className="px-3 py-1.5 bg-[var(--accent)] text-white cursor-pointer"
                  >
                    + ADD TRACKED ITEM
                  </button>
                </div>
              </div>

              {/* Active Tracked Items */}
              <div className="border border-[var(--border)] bg-[var(--surface)] p-3 sm:p-4 space-y-2.5">
                <div className="flex justify-between text-xs mono">
                  <span className="text-[var(--muted)]">TRACKED ITEMS ({state?.items.length || 0})</span>
                  <button type="button" onClick={() => void refresh()} className="text-[var(--accent)] cursor-pointer">
                    REFRESH
                  </button>
                </div>

                {(!state || state.items.length === 0) && (
                  <div className="text-xs mono text-[var(--muted)] py-3">
                    Belum ada event [PECUT] atau email urgent yang ter-track.
                  </div>
                )}

                <div className="space-y-2">
                  {state?.items.map((item) => (
                    <div key={item.id} className="border border-[var(--border)] bg-[var(--bg)] p-3 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs mono">
                        <span className="font-semibold">
                          [{item.source.toUpperCase()} · T{item.tier}] {item.title}
                        </span>
                        <span className="text-[var(--accent)]">
                          {item.status} ({item.notif_count}/{item.tier === 3 ? 1 : 3})
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 text-xs mono">
                        <button
                          type="button"
                          onClick={() => void brainApi.simulateTick(item.id).then(refresh)}
                          className="px-2 py-1 border border-[var(--accent)] text-[var(--accent)] cursor-pointer"
                        >
                          + SIM TICK
                        </button>
                        <button
                          type="button"
                          onClick={() => void brainApi.itemAction(item.id, 'confirm').then(refresh)}
                          className="px-2 py-1 border border-[var(--border)] cursor-pointer"
                        >
                          [OK, Liat]
                        </button>
                        <button
                          type="button"
                          onClick={() => void brainApi.itemAction(item.id, 'otw').then(refresh)}
                          className="px-2 py-1 border border-[var(--border)] cursor-pointer"
                        >
                          [OTW]
                        </button>
                        <button
                          type="button"
                          onClick={() => void brainApi.itemAction(item.id, 'snooze').then(refresh)}
                          className="px-2 py-1 border border-[var(--border)] cursor-pointer"
                        >
                          [Snooze]
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setVoiceItemId(item.id);
                            setTab('voice');
                          }}
                          className="px-2 py-1 border border-[var(--ok)] text-[var(--ok)] cursor-pointer"
                        >
                          [Live Voice]
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Audit Logs */}
              <div className="border border-[var(--border)] bg-[var(--surface)] p-3 space-y-1.5">
                <div className="text-xs mono text-[var(--muted)]">AUDIT LOGS (RECENT)</div>
                <div className="space-y-1 text-xs mono text-[var(--muted)] max-h-40 overflow-y-auto">
                  {state?.logs.slice(0, 12).map((l) => (
                    <div key={l.id} className="truncate">
                      [{new Date(l.created_at).toLocaleTimeString()}] {l.action}{' '}
                      {JSON.stringify(l.details)}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: LIVE VOICE */}
        {tab === 'voice' && (
          <LiveVoicePanel activeItem={activeVoiceItem} onRefresh={() => void refresh()} />
        )}

        {/* TAB 3: REPLY DRAFT GATE */}
        {tab === 'drafts' && (
          <DraftGatePanel
            items={state?.items || []}
            drafts={state?.drafts || []}
            onRefresh={() => void refresh()}
          />
        )}
      </div>
    </div>
  );
}
