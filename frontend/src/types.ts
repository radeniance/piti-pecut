export type PresenceState = 'AWAY' | 'OTW' | 'HOME';

export type ItemStatus =
  | 'PENDING'
  | 'NOTIFYING'
  | 'ESCALATED_CALL'
  | 'CONFIRMED'
  | 'OTW'
  | 'DECLINED'
  | 'EXPIRED';

export type DraftTone = 'FORMAL_ACADEMIC' | 'FORMAL_BUSINESS' | 'CASUAL_POLITE';

export type DraftStatus = 'PENDING_CONFIRM' | 'SENT' | 'SAVED_DRAFT' | 'DISCARDED';

export interface UserSettings {
  id: number;
  presence_state: PresenceState;
  is_muted: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
  laptop_online: boolean;
  voice_name: string;
  persona_prompt: string;
  updated_at: string;
}

export interface TrackedItem {
  id: number;
  source: 'calendar' | 'gmail' | 'whatsapp';
  external_id: string;
  thread_id?: string;
  title: string;
  summary: string;
  meeting_url?: string;
  sender_email?: string;
  event_time?: string;
  tier: 1 | 2 | 3;
  is_emergency: boolean;
  status: ItemStatus;
  notif_count: number;
  next_notif_at: string;
  call_attempts: number;
  call_answered: boolean;
  created_at: string;
  updated_at: string;
}

export interface DraftReply {
  id: number;
  tracked_item_id: number;
  channel: 'gmail' | 'whatsapp';
  recipient_email: string;
  subject: string;
  thread_id?: string;
  tone: DraftTone;
  user_instruction: string;
  draft_body: string;
  status: DraftStatus;
  external_draft_id?: string;
  created_at: string;
}

export interface EscalationLog {
  id: number;
  tracked_item_id?: number;
  action: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface LiveQuotaInfo {
  sessions_today: number;
  daily_limit: number;
  context_limit: number;
}

export interface BrainStateResponse {
  settings: UserSettings;
  google_connected: boolean;
  telegram_enabled: boolean;
  twilio_enabled: boolean;
  gemini_enabled: boolean;
  live_quota?: LiveQuotaInfo;
  items: TrackedItem[];
  drafts: DraftReply[];
  logs: EscalationLog[];
}

export interface LiveSessionCredentials {
  interaction_id: string;
  auth_token: string;
  model: string;
  voice: string;
  expires_at?: string;
}

export type AvatarMood = 'idle' | 'listening' | 'thinking' | 'speaking' | 'pecut' | 'otw' | 'confirmed';

export interface AvatarExpressionOverride {
  expression?: string;
  pose?: string;
  fx?: string;
}
