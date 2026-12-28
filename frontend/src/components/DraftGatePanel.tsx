import { useState } from 'react';
import { brainApi } from '../lib/api';
import type { DraftReply, TrackedItem } from '../types';

interface Props {
  items: TrackedItem[];
  drafts: DraftReply[];
  onRefresh: () => void;
}

const TONE_LABELS: Record<DraftReply['tone'], string> = {
  FORMAL_ACADEMIC: 'Formal Akademik',
  FORMAL_BUSINESS: 'Formal Bisnis',
  CASUAL_POLITE: 'Kasual Sopan',
};

export function DraftGatePanel({ items, drafts, onRefresh }: Props) {
  const emailItems = items.filter((i) => i.source === 'gmail' || Boolean(i.sender_email));
  const [selectedItemId, setSelectedItemId] = useState<number>(emailItems[0]?.id || 0);
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [editedBodies, setEditedBodies] = useState<Record<number, string>>({});
  const [notice, setNotice] = useState('');

  const handleGenerate = async () => {
    const targetId = selectedItemId || emailItems[0]?.id;
    if (!targetId || !instruction.trim()) return;
    setBusy(true);
    setNotice('');
    try {
      await brainApi.createDraft(targetId, instruction.trim());
      setInstruction('');
      setNotice('Draf siap ditinjau sebelum dikirim.');
      onRefresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirm = async (draft: DraftReply, action: 'send' | 'save_draft' | 'discard') => {
    setBusy(true);
    setNotice('');
    try {
      await brainApi.confirmDraft(draft.id, action, editedBodies[draft.id] ?? draft.draft_body);
      setNotice(`Draf #${draft.id} selesai (${action.replace('_', ' ')}).`);
      onRefresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Susun Balasan Email</h2>
            <p className="text-xs text-[var(--muted)]">
              Nada otomatis menyesuaikan pengirim &middot; Tidak pernah dikirim tanpa klik konfirmasimu
            </p>
          </div>
          {notice && <span className="text-xs text-[var(--cyan)]">{notice}</span>}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <select
            value={selectedItemId || emailItems[0]?.id || ''}
            onChange={(e) => setSelectedItemId(Number(e.target.value))}
            className="px-4 py-2.5 rounded-2xl text-xs border border-[var(--border)] bg-[var(--surface-soft)] text-[var(--ink)] outline-none"
          >
            {emailItems.length === 0 && <option value="">Belum ada email urgent masuk</option>}
            {emailItems.map((it) => (
              <option key={it.id} value={it.id}>
                {it.title} ({it.sender_email || 'Gmail'})
              </option>
            ))}
          </select>

          <div className="md:col-span-2 flex gap-2">
            <input
              type="text"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder="Tulis inti balasan santai (misal: bilang lagi otw pulang, revisi beres malam ini)"
              className="flex-1 px-4 py-2.5 rounded-2xl text-xs border border-[var(--border)] bg-[var(--surface-soft)] text-[var(--ink)] outline-none focus:border-[var(--pink)]"
            />
            <button
              type="button"
              disabled={busy || emailItems.length === 0 || !instruction.trim()}
              onClick={handleGenerate}
              className="px-5 py-2.5 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer disabled:opacity-40 shrink-0"
            >
              Buat Draf
            </button>
          </div>
        </div>
      </div>

      <div className="space-y-4">
        {drafts.length === 0 && (
          <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center space-y-1">
            <p className="text-sm font-medium">Belum ada draf menunggu konfirmasi</p>
            <p className="text-xs text-[var(--muted)]">
              Draf yang dibuat lewat Voice atau form di atas akan muncul di sini untuk kamu tinjau dulu.
            </p>
          </div>
        )}
        {drafts.map((d) => (
          <div key={d.id} className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-medium truncate">{d.subject}</div>
                <div className="text-xs text-[var(--muted)] truncate">Kepada: {d.recipient_email || '-'}</div>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="px-3 py-1 rounded-full bg-[var(--surface-soft)] text-[var(--pink)]">
                  {TONE_LABELS[d.tone]}
                </span>
                <span className="px-3 py-1 rounded-full bg-[var(--surface-soft)] text-[var(--muted)]">
                  {d.status.replace('_', ' ')}
                </span>
              </div>
            </div>

            <textarea
              rows={4}
              disabled={d.status !== 'PENDING_CONFIRM'}
              value={editedBodies[d.id] ?? d.draft_body}
              onChange={(e) => setEditedBodies((prev) => ({ ...prev, [d.id]: e.target.value }))}
              className="w-full p-3.5 rounded-2xl text-sm border border-[var(--border)] bg-[var(--surface-soft)] text-[var(--ink)] leading-relaxed outline-none focus:border-[var(--pink)]"
            />

            {d.status === 'PENDING_CONFIRM' && (
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleConfirm(d, 'send')}
                  className="px-4 py-2 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer hover:opacity-90"
                >
                  Kirim via Gmail
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleConfirm(d, 'save_draft')}
                  className="px-4 py-2 rounded-full text-xs font-medium bg-[var(--surface-soft)] border border-[var(--border-strong)] cursor-pointer"
                >
                  Simpan ke Draft Gmail
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleConfirm(d, 'discard')}
                  className="px-4 py-2 rounded-full text-xs font-medium text-[var(--err)] hover:bg-[var(--surface-soft)] cursor-pointer"
                >
                  Buang
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
