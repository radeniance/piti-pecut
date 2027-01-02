import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

interface RadenianceRigAPI {
  draw: (ctx: CanvasRenderingContext2D, opts: Record<string, unknown>) => void;
}

declare global {
  interface Window {
    RadenianceRig?: RadenianceRigAPI;
    __TAURI_INTERNALS__?: unknown;
  }
}

type Corner = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
type MicMode = 'hold' | 'handsfree';
type HotkeyPreset = 'ctrl_shift_space' | 'right_alt' | 'ctrl_alt_space' | 'f9';

interface Diagnostics {
  agy_found: boolean;
  agy_path?: string | null;
  pilot_found: boolean;
  uia_found?: boolean;
  skydive_enabled?: boolean;
  skydive_running?: boolean;
  skydive_planner_mode?: 'auto' | 'agy_pro';
  workspace_dir: string;
  ptt_hotkey: HotkeyPreset;
  ptt_label: string;
}

interface UserMemoryItem {
  id: number;
  key: string;
  tier: 'core' | 'archive';
  category: string;
  content: string;
  use_count: number;
}

interface PlaybookSkillItem {
  slug: string;
  name: string;
  triggers: string[];
  learned: boolean;
}

interface LiveLogEntry {
  time: string;
  tag: string;
  detail: string;
}

interface PendingConfirmEvent {
  kind: 'antigravity' | 'power' | 'skydive';
  label: string;
  payload: string;
}

const HOTKEY_OPTIONS: { id: HotkeyPreset; label: string; note?: string }[] = [
  { id: 'ctrl_shift_space', label: 'Ctrl+Shift+Space', note: 'Default' },
  { id: 'right_alt', label: 'Right Alt', note: 'Single Key' },
  { id: 'ctrl_alt_space', label: 'Ctrl+Alt+Space' },
  { id: 'f9', label: 'F9', note: 'Single Key' },
];

const VOICE_OPTIONS = [
  { id: 'Puck', label: 'Puck — Male Upbeat (Jarvis Default)' },
  { id: 'Charon', label: 'Charon — Male Informative (Mentor)' },
  { id: 'Orus', label: 'Orus — Male Firm (Mode Pecut)' },
  { id: 'Fenrir', label: 'Fenrir — Male Excitable' },
  { id: 'Zubenelgenubi', label: 'Zubenelgenubi — Male Casual' },
];

const MINI_CORNER_CLASSES: Record<Corner, string> = {
  'top-left': 'top-2.5 left-2.5',
  'top-right': 'top-2.5 right-2.5',
  'bottom-left': 'bottom-2.5 left-2.5',
  'bottom-right': 'bottom-2.5 right-2.5',
};

const isTauri = () => Boolean(window.__TAURI_INTERNALS__);

function nowHHMMSS() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ControlCenterApp() {
  const [brainUrl, setBrainUrl] = useState(
    () => localStorage.getItem('piniance_api_base') || 'http://localhost:8090',
  );
  const [apiSecret, setApiSecret] = useState(
    () => localStorage.getItem('piniance_api_secret') || 'dev-local-secret',
  );
  const [hotkey, setHotkey] = useState<HotkeyPreset>(
    () => (localStorage.getItem('piniance_ptt_hotkey') as HotkeyPreset) || 'ctrl_shift_space',
  );
  const [hotkeyLabel, setHotkeyLabel] = useState('Ctrl+Shift+Space');
  const [micMode, setMicMode] = useState<MicMode>(
    () => (localStorage.getItem('piniance_mic_mode') as MicMode) || 'hold',
  );
  const [corner, setCorner] = useState<Corner>(
    () => (localStorage.getItem('piniance_corner') as Corner) || 'bottom-right',
  );
  const [autoHideSec, setAutoHideSec] = useState<number>(
    () => Number(localStorage.getItem('piniance_autohide_sec') || '5'),
  );
  const [chimeEnabled, setChimeEnabled] = useState<boolean>(
    () => localStorage.getItem('piniance_chime_enabled') !== 'false',
  );
  const [auraEnabled, setAuraEnabled] = useState<boolean>(
    () => localStorage.getItem('piniance_aura_enabled') !== 'false',
  );

  const [voiceName, setVoiceName] = useState('Puck');
  const [personaPrompt, setPersonaPrompt] = useState('');
  const [brainOnline, setBrainOnline] = useState(false);
  const [sessionsToday, setSessionsToday] = useState(0);
  const [dailyLimit, setDailyLimit] = useState(20);
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [previewWoken, setPreviewWoken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState('');
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmEvent | null>(null);
  const [skydiveEnabled, setSkydiveEnabled] = useState(true);
  const [skydiveRunning, setSkydiveRunning] = useState(false);
  const [skydivePlannerMode, setSkydivePlannerMode] = useState<'auto' | 'agy_pro'>('auto');
  const [skydiveGoal, setSkydiveGoal] = useState('');
  const [skydiveHideControl, setSkydiveHideControl] = useState(true);
  const [skydiveStatusMsg, setSkydiveStatusMsg] = useState('Standby · Jalan sampai selesai / klik STOP (Esc×2)');
  const [memories, setMemories] = useState<UserMemoryItem[]>([]);
  const [memoryCounts, setMemoryCounts] = useState({ core: 0, archive: 0 });
  const [skills, setSkills] = useState<PlaybookSkillItem[]>([]);
  const [reflecting, setReflecting] = useState(false);
  const [logs, setLogs] = useState<LiveLogEntry[]>([
    { time: nowHHMMSS(), tag: 'SYSTEM', detail: 'PiNiance Desktop Control Center aktif.' },
  ]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewWokenRef = useRef(previewWoken);
  previewWokenRef.current = previewWoken;

  const pushLog = useCallback((tag: string, detail: string) => {
    setLogs((prev) => [{ time: nowHHMMSS(), tag, detail }, ...prev.slice(0, 39)]);
  }, []);

  const syncToOverlay = useCallback(async (patch: Record<string, unknown>) => {
    if (!isTauri()) return;
    await invoke('emit_desktop_sync', {
      event: 'piniance-config-updated',
      payload: patch,
    }).catch(() => undefined);
  }, []);

  const refreshBrain = useCallback(
    async (urlOverride?: string, secretOverride?: string) => {
      const targetUrl = (urlOverride ?? brainUrl).trim();
      const targetSecret = (secretOverride ?? apiSecret).trim();
      try {
        let data: Record<string, unknown>;
        if (isTauri()) {
          data = await invoke<Record<string, unknown>>('fetch_brain_state', {
            brainUrl: targetUrl,
            apiSecret: targetSecret,
          });
        } else {
          const res = await fetch(`${targetUrl}/api/state`, {
            headers: { 'X-PiNiance-Secret': targetSecret },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          data = (await res.json()) as Record<string, unknown>;
        }
        setBrainOnline(true);
        const settings = (data.settings as Record<string, unknown>) || {};
        if (typeof settings.voice_name === 'string' && settings.voice_name) {
          setVoiceName(settings.voice_name);
        }
        if (typeof settings.persona_prompt === 'string') {
          setPersonaPrompt(settings.persona_prompt);
        }
        const quota = (data.live_quota as Record<string, unknown>) || {};
        if (typeof quota.sessions_today === 'number') setSessionsToday(quota.sessions_today);
        if (typeof quota.daily_limit === 'number') setDailyLimit(quota.daily_limit);

        // Fetch Hermes-Lite Memories & Playbook Skills
        if (isTauri()) {
          const memData = await invoke<{ core_count?: number; archive_count?: number; memories?: UserMemoryItem[] }>(
            'fetch_brain_memories',
            { brainUrl: targetUrl, apiSecret: targetSecret },
          ).catch(() => null);
          if (memData) {
            setMemories(memData.memories || []);
            setMemoryCounts({ core: memData.core_count || 0, archive: memData.archive_count || 0 });
          }
          const skData = await invoke<{ skills?: PlaybookSkillItem[] }>('fetch_brain_skills', {
            brainUrl: targetUrl,
            apiSecret: targetSecret,
          }).catch(() => null);
          if (skData) setSkills(skData.skills || []);
        }
      } catch {
        setBrainOnline(false);
      }
    },
    [apiSecret, brainUrl],
  );

  // Initial load: runtime env config, diagnostics, persisted hotkey -> Rust, and Brain telemetry
  useEffect(() => {
    const boot = async () => {
      let resolvedUrl = brainUrl;
      let resolvedSecret = apiSecret;
      if (isTauri()) {
        const runtime = await invoke<{ brain_url?: string | null; api_secret?: string | null }>(
          'get_runtime_config',
        ).catch(() => ({ brain_url: undefined, api_secret: undefined }));
        if (runtime.brain_url) {
          resolvedUrl = runtime.brain_url;
          setBrainUrl(runtime.brain_url);
        }
        if (runtime.api_secret) {
          resolvedSecret = runtime.api_secret;
          setApiSecret(runtime.api_secret);
        }
        const savedHk = (localStorage.getItem('piniance_ptt_hotkey') as HotkeyPreset) || 'ctrl_shift_space';
        const lbl = await invoke<string>('set_ptt_hotkey', { preset: savedHk }).catch(() => 'Ctrl+Shift+Space');
        setHotkey(savedHk);
        setHotkeyLabel(lbl);

        const d = await invoke<Diagnostics>('get_desktop_diagnostics').catch(() => null);
        if (d) {
          setDiag(d);
          if (typeof d.skydive_enabled === 'boolean') setSkydiveEnabled(d.skydive_enabled);
          if (typeof d.skydive_running === 'boolean') setSkydiveRunning(d.skydive_running);
          if (d.skydive_planner_mode === 'auto' || d.skydive_planner_mode === 'agy_pro') {
            setSkydivePlannerMode(d.skydive_planner_mode);
          }
        }
      }
      await refreshBrain(resolvedUrl, resolvedSecret);
    };
    void boot();
    const timer = window.setInterval(() => void refreshBrain(), 15000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live event bridge from pure click-through Overlay & Rust SkyDive engine
  useEffect(() => {
    if (!isTauri()) return;
    let unLog: (() => void) | undefined;
    let unConfirm: (() => void) | undefined;
    let unSkyStatus: (() => void) | undefined;
    let unSkyResult: (() => void) | undefined;

    void listen<{ tag: string; detail: string }>('piniance-overlay-log', (ev) => {
      pushLog(ev.payload.tag || 'OVERLAY', ev.payload.detail || '');
    }).then((fn) => {
      unLog = fn;
    });

    void listen<PendingConfirmEvent | null>('piniance-confirm-request', (ev) => {
      setPendingConfirm(ev.payload);
      if (ev.payload) {
        pushLog('CONFIRM_GATE', ev.payload.label);
        void invoke('open_control_center').catch(() => undefined);
      }
    }).then((fn) => {
      unConfirm = fn;
    });

    void listen<{ running?: boolean; state?: string; step?: number; max_steps?: number; message?: string; summary?: string }>(
      'piniance-skydive-status',
      (ev) => {
        const p = ev.payload || {};
        if (typeof p.running === 'boolean') setSkydiveRunning(p.running);
        const txt = p.message || p.summary || '';
        if (txt) setSkydiveStatusMsg(txt);
      },
    ).then((fn) => {
      unSkyStatus = fn;
    });

    void listen<{ ok: boolean; goal: string; steps: number; summary: string }>('piniance-skydive-result', (ev) => {
      setSkydiveRunning(false);
      setSkydiveStatusMsg(ev.payload.summary || (ev.payload.ok ? 'Selesai' : 'Dihentikan'));
      pushLog(ev.payload.ok ? 'SKYDIVE_OK' : 'SKYDIVE_STOP', `${ev.payload.goal}: ${ev.payload.summary}`);
    }).then((fn) => {
      unSkyResult = fn;
    });

    return () => {
      unLog?.();
      unConfirm?.();
      unSkyStatus?.();
      unSkyResult?.();
    };
  }, [pushLog]);

  // Mini RadenianceRig preview animation
  useEffect(() => {
    let rafId = 0;
    const render = (ms: number) => {
      const canvas = canvasRef.current;
      if (canvas && window.RadenianceRig) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          const active = previewWokenRef.current;
          window.RadenianceRig.draw(ctx, {
            x: canvas.width / 2,
            y: canvas.height - 2,
            scale: 0.4,
            t: ms / 1000,
            framing: 'bust',
            expression: active ? 'wink' : 'neutral',
            pose: active ? 'present' : 'idle',
            motion: active ? 'talk' : 'idle',
            blink: 'auto',
            speaking: active,
            fx: active ? 'sparkle' : 'none',
            shadow: false,
          });
        }
      }
      rafId = requestAnimationFrame(render);
    };
    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const handleSelectHotkey = async (preset: HotkeyPreset) => {
    setHotkey(preset);
    localStorage.setItem('piniance_ptt_hotkey', preset);
    let label = HOTKEY_OPTIONS.find((h) => h.id === preset)?.label || 'Ctrl+Shift+Space';
    if (isTauri()) {
      label = await invoke<string>('set_ptt_hotkey', { preset }).catch(() => label);
    }
    setHotkeyLabel(label);
    pushLog('HOTKEY', `Hold-to-Talk diubah ke ${label}`);
  };

  const handleSelectMicMode = async (mode: MicMode) => {
    setMicMode(mode);
    localStorage.setItem('piniance_mic_mode', mode);
    await syncToOverlay({ mic_mode: mode });
    pushLog('MIC_MODE', `Mode diubah ke ${mode === 'hold' ? 'Hold-to-Talk' : 'Hands-Free Live'}`);
  };

  const handleSelectCorner = async (nextCorner: Corner) => {
    setCorner(nextCorner);
    localStorage.setItem('piniance_corner', nextCorner);
    await syncToOverlay({ corner: nextCorner });
    pushLog('OVERLAY', `Posisi HUD -> ${nextCorner}`);
  };

  const handleAutoHideChange = async (sec: number) => {
    setAutoHideSec(sec);
    localStorage.setItem('piniance_autohide_sec', String(sec));
    await syncToOverlay({ autohide_sec: sec });
  };

  const handleToggleChime = async (enabled: boolean) => {
    setChimeEnabled(enabled);
    localStorage.setItem('piniance_chime_enabled', String(enabled));
    await syncToOverlay({ chime_enabled: enabled });
  };

  const handleToggleAura = async (enabled: boolean) => {
    setAuraEnabled(enabled);
    localStorage.setItem('piniance_aura_enabled', String(enabled));
    await syncToOverlay({ aura_enabled: enabled });
  };

  const handleTestWake = async (wake: boolean) => {
    setPreviewWoken(wake);
    if (!isTauri()) return;
    await invoke('emit_desktop_sync', {
      event: wake ? 'piniance-test-wake' : 'piniance-test-hide',
      payload: { corner, hotkey_label: hotkeyLabel },
    }).catch(() => undefined);
  };

  const handleSaveAll = async () => {
    setSaving(true);
    setSaveFeedback('');
    const cleanUrl = brainUrl.trim().replace(/\/+$/, '') || 'http://localhost:8090';
    const cleanSecret = apiSecret.trim() || 'dev-local-secret';
    localStorage.setItem('piniance_api_base', cleanUrl);
    localStorage.setItem('piniance_api_secret', cleanSecret);

    await syncToOverlay({
      brain_url: cleanUrl,
      api_secret: cleanSecret,
      corner,
      autohide_sec: autoHideSec,
      chime_enabled: chimeEnabled,
      aura_enabled: auraEnabled,
      mic_mode: micMode,
      ptt_hotkey: hotkey,
      ptt_label: hotkeyLabel,
    });

    try {
      if (isTauri()) {
        await invoke('save_brain_persona', {
          brainUrl: cleanUrl,
          apiSecret: cleanSecret,
          voiceName,
          personaPrompt: personaPrompt.trim(),
        });
      }
      await refreshBrain(cleanUrl, cleanSecret);
      setSaveFeedback('Tersimpan & sinkron');
      pushLog('SYNC', `Voice=${voiceName}, Brain=${cleanUrl}`);
    } catch (err) {
      setSaveFeedback(`Tersimpan lokal (Brain offline: ${err instanceof Error ? err.message : String(err)})`);
    } finally {
      setSaving(false);
      window.setTimeout(() => setSaveFeedback(''), 3000);
    }
  };

  const resolveConfirm = async (approve: boolean) => {
    const req = pendingConfirm;
    setPendingConfirm(null);
    if (!req || !isTauri()) return;
    if (req.kind === 'skydive') {
      await invoke('skydive_resolve_confirm', { approve }).catch(() => undefined);
    } else {
      await invoke('emit_desktop_sync', {
        event: 'piniance-confirm-decision',
        payload: { approve, kind: req.kind, payload: req.payload },
      }).catch(() => undefined);
    }
    pushLog('CONFIRM', `${approve ? 'Disetujui' : 'Dibatalkan'}: ${req.payload}`);
  };

  const handleToggleSkyDive = async (next: boolean) => {
    setSkydiveEnabled(next);
    if (isTauri()) {
      await invoke('skydive_set_enabled', { enabled: next }).catch(() => undefined);
    }
    pushLog('SKYDIVE', `Engine ${next ? 'ENABLED' : 'DISABLED'}`);
  };

  const handleSelectPlannerMode = async (mode: 'auto' | 'agy_pro') => {
    setSkydivePlannerMode(mode);
    if (isTauri()) {
      await invoke('skydive_set_planner_mode', { mode }).catch(() => undefined);
    }
    pushLog('SKYDIVE', `Planner -> ${mode === 'agy_pro' ? 'Antigravity Pro (agy.exe)' : 'Auto (Fast Cascade -> Pro Fallback)'}`);
  };

  const handleRunSkyDive = async () => {
    const goal = skydiveGoal.trim();
    if (!goal || !isTauri()) return;
    if (skydiveHideControl) {
      await invoke('hide_control_center').catch(() => undefined);
      await new Promise((r) => window.setTimeout(r, 350));
    }
    try {
      await invoke('skydive_start', {
        goal,
        maxSteps: 35,
        brainUrl: brainUrl.trim(),
        apiSecret: apiSecret.trim(),
      });
      setSkydiveRunning(true);
      setSkydiveStatusMsg(`Menjalankan: ${goal}`);
      pushLog('SKYDIVE_RUN', goal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSkydiveStatusMsg(msg);
      pushLog('SKYDIVE_ERR', msg);
    }
  };

  const handleDeleteMemory = async (id: number) => {
    if (!isTauri()) return;
    await invoke('delete_brain_memory', { brainUrl: brainUrl.trim(), apiSecret: apiSecret.trim(), id }).catch(() => undefined);
    setMemories((prev) => prev.filter((m) => m.id !== id));
    pushLog('MEMORY', `Memori #${id} dihapus`);
  };

  const handleDeleteSkill = async (slug: string) => {
    if (!isTauri()) return;
    await invoke('delete_brain_skill', { brainUrl: brainUrl.trim(), apiSecret: apiSecret.trim(), slug }).catch(() => undefined);
    setSkills((prev) => prev.filter((s) => s.slug !== slug));
    pushLog('SKILL', `Skill ${slug} dihapus`);
  };

  const handleManualReflect = async () => {
    if (!isTauri() || reflecting) return;
    setReflecting(true);
    try {
      const res = await invoke<{ summary?: string; memories_saved?: number; skill_saved?: string }>(
        'trigger_brain_reflection',
        {
          brainUrl: brainUrl.trim(),
          apiSecret: apiSecret.trim(),
          transcript: logs.slice(0, 12).map((l) => `[${l.tag}] ${l.detail}`),
          force: true,
        },
      );
      pushLog('HERMES_LEARN', res.summary || `Tersimpan ${res.memories_saved || 0} memori baru`);
      await refreshBrain();
    } catch (err) {
      pushLog('HERMES_ERR', String(err));
    } finally {
      setReflecting(false);
    }
  };

  const handleStopSkyDive = async () => {
    if (!isTauri()) return;
    await invoke('skydive_stop', { reason: 'SkyDive dihentikan dari tombol STOP Control Center.' }).catch(() => undefined);
    setSkydiveRunning(false);
    pushLog('SKYDIVE_KILL', 'Emergency stop dipicu');
  };

  return (
    <div className="h-screen w-screen overflow-y-auto bg-[#0c0f14] text-[#eef2f6] antialiased selection:bg-[#ee6b98]/30">
      {/* Top Technical Monolith Command Bar */}
      <header className="sticky top-0 z-20 border-b border-white/10 bg-[#11151c] px-5 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-7 h-7 rounded-[2px] bg-[#ee6b98] text-white font-mono font-bold text-xs flex items-center justify-center">
            PN
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="font-mono text-xs font-semibold tracking-wider uppercase">
                PINIANCE DESKTOP // CONTROL CENTER
              </h1>
              <span
                className={`px-2 py-0.5 text-[11px] font-mono border ${
                  brainOnline
                    ? 'border-[#3eb4d4]/50 text-[#3eb4d4] bg-[#3eb4d4]/10'
                    : 'border-[#ee6b98]/50 text-[#ee6b98] bg-[#ee6b98]/10'
                }`}
              >
                {brainOnline ? 'BRAIN ONLINE' : 'BRAIN OFFLINE'}
              </span>
            </div>
            <p className="text-[11px] text-[#8b95a5]">
              Tutup window (X) untuk sembunyi di System Tray · Overlay berjalan 100% pure click-through
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs font-mono">
          <button
            type="button"
            onClick={() => void refreshBrain()}
            className="px-3 py-1.5 border border-white/15 bg-[#171c25] hover:border-[#3eb4d4] text-[#cbd5e1] cursor-pointer"
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={() => isTauri() && void invoke('open_url', { url: brainUrl }).catch(() => undefined)}
            className="px-3 py-1.5 border border-white/15 bg-[#171c25] hover:border-[#3eb4d4] text-[#3eb4d4] cursor-pointer"
          >
            Web Dashboard ↗
          </button>
          <button
            type="button"
            onClick={() => isTauri() && void invoke('hide_control_center').catch(() => undefined)}
            className="px-3 py-1.5 border border-[#ee6b98]/50 text-[#ee6b98] hover:bg-[#ee6b98]/15 cursor-pointer"
          >
            Hide to Tray
          </button>
        </div>
      </header>

      <main className="p-5 space-y-4 max-w-6xl mx-auto">
        {/* Pending Confirmation Gate (routed here cleanly so Overlay stays 100% click-through!) */}
        {pendingConfirm && (
          <div className="border border-[#ee6b98] bg-[#ee6b98]/10 p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="font-mono text-xs font-semibold text-[#ee6b98] uppercase">
                Konfirmasi Aksi Sensitif ({pendingConfirm.kind})
              </div>
              <p className="text-sm text-white mt-0.5">{pendingConfirm.label}</p>
            </div>
            <div className="flex items-center gap-2 font-mono text-xs">
              <button
                type="button"
                onClick={() => void resolveConfirm(true)}
                className="px-4 py-1.5 bg-[#ee6b98] text-white font-semibold cursor-pointer"
              >
                Ya, Jalankan
              </button>
              <button
                type="button"
                onClick={() => void resolveConfirm(false)}
                className="px-4 py-1.5 border border-white/20 text-[#cbd5e1] cursor-pointer"
              >
                Batal
              </button>
            </div>
          </div>
        )}

        {/* 4-Cell Telemetry Strip */}
        <div className="grid grid-cols-2 md:grid-cols-4 border border-white/10 bg-[#12161e] divide-y md:divide-y-0 md:divide-x divide-white/10 font-mono text-xs">
          <div className="p-3">
            <div className="text-[11px] text-[#7c8799]">BRAIN ENDPOINT</div>
            <div className="mt-1 font-semibold text-[#3eb4d4] truncate">{brainUrl}</div>
          </div>
          <div className="p-3">
            <div className="text-[11px] text-[#7c8799]">AGY CLI BRIDGE</div>
            <div className={`mt-1 font-semibold ${diag?.agy_found ? 'text-[#4ade80]' : 'text-[#f87171]'}`}>
              {diag?.agy_found ? 'READY (--mode auto)' : 'NOT FOUND'}
            </div>
          </div>
          <div className="p-3">
            <div className="text-[11px] text-[#7c8799]">BROWSER PILOT CDP</div>
            <div className={`mt-1 font-semibold ${diag?.pilot_found ? 'text-[#3eb4d4]' : 'text-[#f87171]'}`}>
              {diag?.pilot_found ? 'Chrome :9222 Ready' : 'Script Missing'}
            </div>
          </div>
          <div className="p-3">
            <div className="text-[11px] text-[#7c8799]">FREE TIER LIVE RPD</div>
            <div
              className={`mt-1 font-semibold ${
                sessionsToday >= Math.ceil(dailyLimit * 0.8) ? 'text-[#ee6b98]' : 'text-white'
              }`}
            >
              {sessionsToday} / {dailyLimit} Sesi Hari Ini
            </div>
          </div>
        </div>

        {/* Main 12-Col Sharp Utility Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left 7 Cols: Live Overlay Preview + Hotkey + Corner Picker */}
          <div className="lg:col-span-7 space-y-4">
            {/* Pure Click-Through Overlay Monitor Simulator */}
            <section className="border border-white/10 bg-[#12161e] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-[#cbd5e1]">
                    Pure Click-Through Overlay HUD
                  </h2>
                  <p className="text-[11px] text-[#7c8799]">
                    Overlay tidak pernah menangkap klik mouse desktop. Uji tampilan HUD langsung di monitormu:
                  </p>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-xs">
                  <button
                    type="button"
                    onClick={() => void handleTestWake(true)}
                    className="px-2.5 py-1 border border-[#ee6b98] text-[#ee6b98] hover:bg-[#ee6b98] hover:text-white cursor-pointer"
                  >
                    ▶ Test Wake
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTestWake(false)}
                    className="px-2.5 py-1 border border-white/15 text-[#94a3b8] hover:text-white cursor-pointer"
                  >
                    Hide
                  </button>
                </div>
              </div>

              <div
                className={`relative h-44 border bg-[#090c10] overflow-hidden transition-all ${
                  previewWoken && auraEnabled
                    ? 'border-[#ee6b98] shadow-[inset_0_0_24px_rgba(238,107,152,0.35),inset_0_0_40px_rgba(62,180,212,0.2)]'
                    : 'border-white/10'
                }`}
              >
                <div
                  className="absolute inset-0 opacity-15"
                  style={{
                    backgroundImage:
                      'linear-gradient(to right, #3eb4d4 1px, transparent 1px), linear-gradient(to bottom, #3eb4d4 1px, transparent 1px)',
                    backgroundSize: '26px 26px',
                  }}
                />
                <div
                  className={`absolute ${MINI_CORNER_CLASSES[corner]} w-64 border border-white/15 bg-[#12161e]/95 p-2.5 flex items-center gap-2.5 transition-all duration-300`}
                >
                  <canvas
                    ref={canvasRef}
                    width={64}
                    height={64}
                    className="w-12 h-12 border border-white/10 bg-[#0b0e13] shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1 font-mono text-[11px]">
                      <span className="text-[#ee6b98] font-semibold">
                        {previewWoken ? 'SPEAKING' : 'STANDBY'}
                      </span>
                      <span className="text-[#3eb4d4] truncate">{hotkeyLabel}</span>
                    </div>
                    <p className="text-[11px] text-[#cbd5e1] truncate mt-0.5">
                      {previewWoken ? 'Siap Bos, About You diputar!' : `Auto-hide ${autoHideSec}s · 0 token`}
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* Hotkey & Corner Customization Split */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Hotkey Customizer */}
              <section className="border border-white/10 bg-[#12161e] p-4 space-y-3">
                <div className="flex items-center justify-between font-mono text-xs">
                  <span className="font-semibold uppercase text-[#cbd5e1]">Hold-to-Talk Hotkey</span>
                  <span className="text-[#3eb4d4]">{hotkeyLabel}</span>
                </div>
                <div className="grid grid-cols-1 gap-1.5 font-mono text-xs">
                  {HOTKEY_OPTIONS.map((opt) => {
                    const active = hotkey === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => void handleSelectHotkey(opt.id)}
                        className={`px-3 py-2 border text-left flex items-center justify-between cursor-pointer transition-colors ${
                          active
                            ? 'border-[#ee6b98] bg-[#ee6b98]/15 text-white'
                            : 'border-white/10 bg-[#0d1117] text-[#94a3b8] hover:border-white/25'
                        }`}
                      >
                        <span>{opt.label}</span>
                        {opt.note && (
                          <span className={active ? 'text-[#ee6b98]' : 'text-[#64748b]'}>{opt.note}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <div className="pt-1 flex items-center justify-between text-xs border-t border-white/10">
                  <span className="text-[#94a3b8]">Mode Mikrofon</span>
                  <div className="inline-flex border border-white/15 font-mono">
                    <button
                      type="button"
                      onClick={() => void handleSelectMicMode('hold')}
                      className={`px-2.5 py-1 cursor-pointer ${
                        micMode === 'hold' ? 'bg-[#ee6b98] text-white' : 'text-[#94a3b8]'
                      }`}
                    >
                      Hold
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSelectMicMode('handsfree')}
                      className={`px-2.5 py-1 cursor-pointer ${
                        micMode === 'handsfree' ? 'bg-[#3eb4d4] text-[#0c0f14] font-semibold' : 'text-[#94a3b8]'
                      }`}
                    >
                      Hands-Free
                    </button>
                  </div>
                </div>
              </section>

              {/* Visual 4-Corner Picker + HUD Toggles */}
              <section className="border border-white/10 bg-[#12161e] p-4 space-y-3">
                <div className="flex items-center justify-between font-mono text-xs">
                  <span className="font-semibold uppercase text-[#cbd5e1]">Posisi HUD Overlay</span>
                  <span className="text-[#3eb4d4]">{corner}</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5 font-mono text-xs">
                  {(
                    [
                      ['top-left', '↖ Top Left'],
                      ['top-right', '↗ Top Right'],
                      ['bottom-left', '↙ Bottom Left'],
                      ['bottom-right', '↘ Bottom Right'],
                    ] as [Corner, string][]
                  ).map(([c, lbl]) => {
                    const active = corner === c;
                    return (
                      <button
                        key={c}
                        type="button"
                        onClick={() => void handleSelectCorner(c)}
                        className={`py-2.5 px-2 border cursor-pointer transition-colors ${
                          active
                            ? 'border-[#ee6b98] bg-[#ee6b98]/15 text-white'
                            : 'border-white/10 bg-[#0d1117] text-[#94a3b8] hover:border-white/25'
                        }`}
                      >
                        {lbl}
                      </button>
                    );
                  })}
                </div>

                <div className="space-y-1.5 pt-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-[#94a3b8]">Auto-Hide Delay</span>
                    <span className="font-mono text-white">{autoHideSec} detik</span>
                  </div>
                  <input
                    type="range"
                    min={2}
                    max={15}
                    value={autoHideSec}
                    onChange={(e) => void handleAutoHideChange(Number(e.target.value))}
                    className="w-full accent-[#ee6b98]"
                  />
                </div>

                <div className="flex items-center justify-between gap-3 pt-1 text-xs border-t border-white/10">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={chimeEnabled}
                      onChange={(e) => void handleToggleChime(e.target.checked)}
                      className="accent-[#ee6b98]"
                    />
                    <span>Audio Chime</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={auraEnabled}
                      onChange={(e) => void handleToggleAura(e.target.checked)}
                      className="accent-[#ee6b98]"
                    />
                    <span>Edge Aura</span>
                  </label>
                </div>
              </section>
            </div>

            {/* Phase 3A: PiNiance SkyDive Engine Deck */}
            <section className="border border-white/10 bg-[#12161e] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-semibold uppercase text-[#ee6b98]">
                    SKYDIVE ENGINE // COMPUTER USE
                  </span>
                  <span
                    className={`px-1.5 py-0.5 text-[10px] border ${
                      diag?.uia_found
                        ? 'border-[#3eb4d4]/40 text-[#3eb4d4] bg-[#3eb4d4]/10'
                        : 'border-white/15 text-[#94a3b8]'
                    }`}
                  >
                    {diag?.uia_found ? 'UIA + VISION READY' : 'VISION ONLY'}
                  </span>
                </div>
                <label className="inline-flex items-center gap-2 cursor-pointer text-[11px]">
                  <input
                    type="checkbox"
                    checked={skydiveEnabled}
                    onChange={(e) => void handleToggleSkyDive(e.target.checked)}
                    className="accent-[#ee6b98]"
                  />
                  <span className={skydiveEnabled ? 'text-[#3fb950]' : 'text-[#94a3b8]'}>
                    {skydiveEnabled ? 'ARMED' : 'DISABLED'}
                  </span>
                </label>
              </div>

              <div className="border border-white/10 bg-[#090c10] px-3 py-2 font-mono text-[11px] flex items-center justify-between gap-2">
                <span className="text-[#cbd5e1] truncate">{skydiveStatusMsg}</span>
                <span className={skydiveRunning ? 'text-[#ee6b98] shrink-0 font-semibold' : 'text-[#64748b] shrink-0'}>
                  {skydiveRunning ? 'RUNNING' : 'IDLE'}
                </span>
              </div>

              <div className="flex flex-wrap gap-2 text-xs">
                <input
                  type="text"
                  value={skydiveGoal}
                  onChange={(e) => setSkydiveGoal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !skydiveRunning) void handleRunSkyDive();
                  }}
                  placeholder="Contoh: Klik tombol Export di CapCut atau buka folder Downloads..."
                  className="flex-1 min-w-[200px] px-2.5 py-1.5 border border-white/15 bg-[#0b0e14] text-white placeholder:text-[#64748b] outline-none focus:border-[#ee6b98]"
                />
                <button
                  type="button"
                  disabled={!skydiveEnabled || skydiveRunning || !skydiveGoal.trim()}
                  onClick={() => void handleRunSkyDive()}
                  className="px-3.5 py-1.5 font-mono bg-[#ee6b98] hover:bg-[#f07da6] text-white font-semibold cursor-pointer disabled:opacity-40"
                >
                  Run SkyDive
                </button>
                <button
                  type="button"
                  disabled={!skydiveRunning}
                  onClick={() => void handleStopSkyDive()}
                  className="px-3.5 py-1.5 font-mono border border-[#f85149] bg-[#f85149]/15 text-[#f85149] font-semibold cursor-pointer disabled:opacity-35"
                >
                  STOP (Esc×2)
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-white/10 text-[11px] text-[#94a3b8]">
                <div className="flex items-center gap-1.5 font-mono">
                  <span>Engine:</span>
                  <button
                    type="button"
                    onClick={() => void handleSelectPlannerMode('auto')}
                    className={`px-2 py-0.5 border cursor-pointer ${
                      skydivePlannerMode === 'auto'
                        ? 'border-[#3eb4d4] bg-[#3eb4d4]/15 text-[#3eb4d4]'
                        : 'border-white/15 text-[#94a3b8]'
                    }`}
                  >
                    Auto (Fast→Pro)
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSelectPlannerMode('agy_pro')}
                    className={`px-2 py-0.5 border cursor-pointer ${
                      skydivePlannerMode === 'agy_pro'
                        ? 'border-[#ee6b98] bg-[#ee6b98]/15 text-[#ee6b98]'
                        : 'border-white/15 text-[#94a3b8]'
                    }`}
                  >
                    Antigravity Pro
                  </button>
                </div>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={skydiveHideControl}
                    onChange={(e) => setSkydiveHideControl(e.target.checked)}
                    className="accent-[#3eb4d4]"
                  />
                  <span>Auto-hide window saat Run</span>
                </label>
                <span className="font-mono text-[#3eb4d4]">Jalan sampai selesai / STOP (Esc×2)</span>
              </div>
            </section>
          </div>

          {/* Right 5 Cols: Voice/Persona + Brain Connection + Live Real-Time Stream */}
          <div className="lg:col-span-5 space-y-4">
            <section className="border border-white/10 bg-[#12161e] p-4 space-y-3">
              <div className="font-mono text-xs font-semibold uppercase tracking-wider text-[#cbd5e1]">
                Suara, Persona &amp; Koneksi Brain
              </div>

              <div className="space-y-2.5 text-xs">
                <label className="block space-y-1">
                  <span className="text-[#94a3b8]">Male Studio Voice (gemini-live-1)</span>
                  <select
                    value={voiceName}
                    onChange={(e) => setVoiceName(e.target.value)}
                    className="w-full px-2.5 py-2 border border-white/15 bg-[#0b0e14] text-white font-mono outline-none focus:border-[#3eb4d4]"
                  >
                    {VOICE_OPTIONS.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-[#94a3b8]">Gaya Bahasa Tambahan (Opsional)</span>
                  <textarea
                    rows={2}
                    value={personaPrompt}
                    onChange={(e) => setPersonaPrompt(e.target.value)}
                    placeholder="Default: gaya JARVIS satire halus, panggil Bos, aku/kamu."
                    className="w-full px-2.5 py-1.5 border border-white/15 bg-[#0b0e14] text-white placeholder:text-[#64748b] outline-none focus:border-[#3eb4d4] resize-none"
                  />
                </label>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="block space-y-1">
                    <span className="text-[#94a3b8]">Brain URL</span>
                    <input
                      type="text"
                      value={brainUrl}
                      onChange={(e) => setBrainUrl(e.target.value)}
                      className="w-full px-2.5 py-1.5 border border-white/15 bg-[#0b0e14] text-white font-mono outline-none focus:border-[#3eb4d4]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[#94a3b8]">API Secret</span>
                    <input
                      type="password"
                      value={apiSecret}
                      onChange={(e) => setApiSecret(e.target.value)}
                      className="w-full px-2.5 py-1.5 border border-white/15 bg-[#0b0e14] text-white font-mono outline-none focus:border-[#3eb4d4]"
                    />
                  </label>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] font-mono text-[#3eb4d4] truncate">{saveFeedback}</span>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveAll()}
                    className="px-4 py-1.5 font-mono bg-[#ee6b98] hover:bg-[#f07da6] text-white font-semibold cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {saving ? 'Menyimpan...' : 'Simpan & Sync'}
                  </button>
                </div>
              </div>
            </section>

            {/* Hermes-Lite Auto-Learning Memory & Playbook Skills Inspector */}
            <section className="border border-white/10 bg-[#12161e] p-4 space-y-2.5">
              <div className="flex items-center justify-between font-mono text-xs gap-2">
                <span className="font-semibold uppercase tracking-wider text-[#ee6b98]">
                  HERMES MEMORY &amp; SKILLS
                </span>
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="text-[#3eb4d4]">
                    {memoryCounts.core} Core · {memoryCounts.archive} Arch · {skills.length} Skills
                  </span>
                  <button
                    type="button"
                    disabled={reflecting || !brainOnline}
                    onClick={() => void handleManualReflect()}
                    className="px-2 py-0.5 border border-[#3eb4d4]/50 text-[#3eb4d4] hover:bg-[#3eb4d4]/15 cursor-pointer disabled:opacity-40"
                  >
                    {reflecting ? 'Belajar...' : 'Reflect'}
                  </button>
                </div>
              </div>

              {/* Active Playbook Skills (*.md) */}
              <div className="flex flex-wrap gap-1.5">
                {skills.length === 0 ? (
                  <span className="text-[11px] font-mono text-[#64748b]">Belum ada playbook skills/*.md</span>
                ) : (
                  skills.map((sk) => (
                    <span
                      key={sk.slug}
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-[10px] font-mono border ${
                        sk.learned
                          ? 'border-[#ee6b98]/60 bg-[#ee6b98]/10 text-[#ee6b98]'
                          : 'border-white/15 bg-[#090c10] text-[#cbd5e1]'
                      }`}
                    >
                      <span>{sk.name}</span>
                      {sk.learned && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteSkill(sk.slug)}
                          className="text-white/60 hover:text-white cursor-pointer"
                          title="Hapus skill hasil belajar"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))
                )}
              </div>

              {/* Learned User Memories */}
              <div className="border border-white/10 bg-[#090c10] p-2 max-h-36 overflow-y-auto space-y-1.5 font-mono text-[11px]">
                {memories.length === 0 ? (
                  <div className="text-[#64748b]">
                    Belum ada memori tersimpan. PiNiance akan belajar kebiasaanmu otomatis seiring ngobrol.
                  </div>
                ) : (
                  memories.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-start justify-between gap-2 border-b border-white/5 pb-1 last:border-none"
                    >
                      <div className="min-w-0">
                        <span className={m.tier === 'core' ? 'text-[#ee6b98]' : 'text-[#64748b]'}>
                          [{m.category}]
                        </span>{' '}
                        <span className="text-[#e2e8f0]">{m.content}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteMemory(m.id)}
                        className="text-[#64748b] hover:text-[#f85149] shrink-0 cursor-pointer px-1"
                        title="Hapus memori"
                      >
                        ×
                      </button>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Real-Time Event Stream */}
            <section className="border border-white/10 bg-[#12161e] p-4 space-y-2.5">
              <div className="flex items-center justify-between font-mono text-xs">
                <span className="font-semibold uppercase tracking-wider text-[#cbd5e1]">
                  Real-Time Event Stream
                </span>
                <button
                  type="button"
                  onClick={() => setLogs([])}
                  className="text-[11px] text-[#7c8799] hover:text-white cursor-pointer"
                >
                  Clear
                </button>
              </div>
              <div className="border border-white/10 bg-[#090c10] p-2.5 h-52 overflow-y-auto space-y-1.5 font-mono text-[11px]">
                {logs.length === 0 ? (
                  <div className="text-[#64748b]">Menunggu aktivitas real-time...</div>
                ) : (
                  logs.map((entry, idx) => (
                    <div key={idx} className="flex items-start gap-2 border-b border-white/5 pb-1 last:border-none">
                      <span className="text-[#64748b] shrink-0">{entry.time}</span>
                      <span className="text-[#3eb4d4] shrink-0">[{entry.tag}]</span>
                      <span className="text-[#e2e8f0] break-words min-w-0">{entry.detail}</span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}
