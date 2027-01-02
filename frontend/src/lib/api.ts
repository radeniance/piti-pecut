import type {
  BrainStateResponse,
  DraftReply,
  LiveSessionCredentials,
  PresenceState,
  TrackedItem,
  UserSettings,
} from '../types';

const LS_BASE = 'piniance_api_base';
const LS_SECRET = 'piniance_api_secret';

function syncApiBaseFromQuery(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const url = new URL(window.location.href);
    const param = (url.searchParams.get('api') || '').trim().replace(/\/+$/, '');
    if (!param) return null;
    if (
      param.startsWith('https://') ||
      param.startsWith('http://localhost:') ||
      param.startsWith('http://127.0.0.1:')
    ) {
      localStorage.setItem(LS_BASE, param);
      url.searchParams.delete('api');
      const cleanPath = `${url.pathname}${url.search}${url.hash}`;
      window.history.replaceState({}, '', cleanPath || '/');
      return param;
    }
  } catch {
    // Ignore malformed query string
  }
  return null;
}

export function getApiConfig(): { baseUrl: string; secret: string } {
  const syncedFromQuery = syncApiBaseFromQuery();
  const defaultOrigin =
    typeof window !== 'undefined' &&
    window.location.origin.startsWith('http') &&
    window.location.port !== '5173' &&
    !window.location.hostname.endsWith('.pages.dev')
      ? window.location.origin
      : 'http://localhost:8090';
  const baseUrl = (
    syncedFromQuery ||
    localStorage.getItem(LS_BASE) ||
    import.meta.env.VITE_API_BASE_URL ||
    defaultOrigin
  ).replace(/\/+$/, '');
  const secret =
    localStorage.getItem(LS_SECRET) ||
    import.meta.env.VITE_API_SECRET ||
    'dev-local-secret';
  return { baseUrl, secret };
}

export function saveApiConfig(baseUrl: string, secret: string): void {
  localStorage.setItem(LS_BASE, baseUrl.trim().replace(/\/+$/, ''));
  localStorage.setItem(LS_SECRET, secret.trim());
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const { baseUrl, secret } = getApiConfig();
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-PiNiance-Secret': secret,
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const brainApi = {
  getState: () => request<BrainStateResponse>('/api/state'),

  setPresence: (state: PresenceState) =>
    request<{ settings: UserSettings; active_meeting?: TrackedItem | null }>('/api/presence', {
      method: 'POST',
      body: JSON.stringify({ state }),
    }),

  setMute: (is_muted: boolean) =>
    request<UserSettings>('/api/mute', {
      method: 'POST',
      body: JSON.stringify({ is_muted }),
    }),

  setQuietHours: (start: string, end: string) =>
    request<UserSettings>('/api/quiet-hours', {
      method: 'POST',
      body: JSON.stringify({ start, end }),
    }),

  setPersona: (voice_name: string, persona_prompt: string) =>
    request<UserSettings>('/api/persona', {
      method: 'POST',
      body: JSON.stringify({ voice_name, persona_prompt }),
    }),

  createItem: (payload: {
    source: 'calendar' | 'gmail';
    title: string;
    summary: string;
    meeting_url?: string;
    sender_email?: string;
    tier: 1 | 2 | 3;
    is_emergency?: boolean;
  }) =>
    request<TrackedItem>('/api/items', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  itemAction: (id: number, action: 'confirm' | 'otw' | 'snooze' | 'decline') =>
    request<TrackedItem>(`/api/items/${id}/action`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  simulateTick: (id: number) =>
    request<TrackedItem>(`/api/items/${id}/simulate-tick`, {
      method: 'POST',
    }),

  createDraft: (tracked_item_id: number, instruction: string) =>
    request<DraftReply>('/api/drafts', {
      method: 'POST',
      body: JSON.stringify({ tracked_item_id, instruction }),
    }),

  confirmDraft: (id: number, action: 'send' | 'save_draft' | 'discard', draft_body?: string) =>
    request<DraftReply>(`/api/drafts/${id}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ action, draft_body }),
    }),

  createLiveSession: (item_id?: number, mode = 'pwa_webrtc_voice') =>
    request<LiveSessionCredentials>('/api/live/session', {
      method: 'POST',
      body: JSON.stringify({ item_id: item_id || 0, mode }),
    }),

  executeLiveTool: (name: string, args: Record<string, unknown>) =>
    request<Record<string, unknown>>('/api/live/tool-call', {
      method: 'POST',
      body: JSON.stringify({ name, args }),
    }),

  reflectSession: (transcript: string[], force = false) =>
    request<{ ok: boolean; memories_saved?: number; summary?: string }>('/api/memory/reflect', {
      method: 'POST',
      body: JSON.stringify({ transcript, force }),
    }),

  buildWebSocketUrl: () => {
    const { baseUrl, secret } = getApiConfig();
    const wsBase = baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
    return `${wsBase}/ws?role=pwa&secret=${encodeURIComponent(secret)}`;
  },
};
