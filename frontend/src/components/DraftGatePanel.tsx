import { useState } from 'react';
import { brainApi } from '../lib/api';
import type { DraftReply, TrackedItem } from '../types';

interface Props {
  items: TrackedItem[];
  drafts: DraftReply[];
  onRefresh: () => void;
}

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
      setNotice('Draft generated! Review tone & text below before confirming send.');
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
      setNotice(`Draft #${draft.id} -> ${action.toUpperCase()}`);
      onRefresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs mono">
          <span className="text-[var(--accent)] font-semibold">ADAPTIVE REPLY DRAFTER (NO AUTO-SEND)</span>
          <span className="text-[var(--muted)]">AUTO-TONE: FORMAL AKADEMIK / BUSINESS / CASUAL</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <select
            value={selectedItemId || emailItems[0]?.id || ''}
            onChange={(e) => setSelectedItemId(Number(e.target.value))}
            className="px-2.5 py-2 text-xs mono border border-[var(--border)] bg-[var(--bg)] text-[var(--ink)]"
          >
            {emailItems.length === 0 && <option value="">No email items yet</option>}
            {emailItems.map((it) => (
              <option key={it.id} value={it.id}>
                #{it.id} {it.title} ({it.sender_email || 'unknown'})
              </option>
            ))}
          </select>

          <input
            type="text"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="Instruksi santai (misal: bilang lagi otw pulang, revisi beres malam ini)"
            className="sm:col-span-2 px-3 py-2 text-xs border border-[var(--border)] bg-[var(--bg)] text-[var(--ink)]"
          />
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-xs mono text-[var(--muted)]">{notice}</span>
          <button
            type="button"
            disabled={busy || emailItems.length === 0 || !instruction.trim()}
            onClick={handleGenerate}
            className="px-3 py-1.5 text-xs mono bg-[var(--accent)] text-white cursor-pointer disabled:opacity-40"
          >
            GENERATE DRAFT
          </button>
        </div>
      </div>

      <div className="space-y-3">
        {drafts.length === 0 && (
          <div className="border border-[var(--border)] bg-[var(--surface)] p-4 text-xs mono text-[var(--muted)]">
            No reply drafts yet. Create a Gmail tracked item first, then dictate a reply above.
          </div>
        )}
        {drafts.map((d) => (
          <div key={d.id} className="border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs mono">
              <span className="font-semibold">
                TO: {d.recipient_email || '(unspecified)'} &middot; {d.subject}
              </span>
              <div className="flex items-center gap-2">
                <span className="px-1.5 py-0.5 border border-[var(--border)] text-[var(--accent)]">{d.tone}</span>
                <span className="px-1.5 py-0.5 border border-[var(--border)]">{d.status}</span>
              </div>
            </div>
            <textarea
              rows={4}
              disabled={d.status !== 'PENDING_CONFIRM'}
              value={editedBodies[d.id] ?? d.draft_body}
              onChange={(e) => setEditedBodies((prev) => ({ ...prev, [d.id]: e.target.value }))}
              className="w-full p-2.5 text-xs border border-[var(--border)] bg-[var(--bg)] text-[var(--ink)] leading-relaxed"
            />
            {d.status === 'PENDING_CONFIRM' && (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleConfirm(d, 'send')}
                  className="px-3 py-1.5 text-xs mono bg-[var(--accent)] text-white cursor-pointer"
                >
                  GAS KIRIM (messages.send)
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleConfirm(d, 'save_draft')}
                  className="px-3 py-1.5 text-xs mono border border-[var(--border)] bg-[var(--bg)] cursor-pointer"
                >
                  SIMPAN GMAIL DRAFT
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleConfirm(d, 'discard')}
                  className="px-3 py-1.5 text-xs mono border border-[var(--err)] text-[var(--err)] cursor-pointer"
                >
                  DISCARD
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
