'use client';

/**
 * Retainers — client health and deliverables (retainer health plan).
 *
 *   · `ContractLine` — "Contract: open · 12-month term · renews 31 Mar", or
 *     "Contract: missing" in amber. The contract is a link (a Drive URL).
 *   · `HealthDots` — the last six months' client health, as coloured dots.
 *   · `MonthHealthPanel` — on a month: Green / Amber / Red with a one-line
 *     note, and the deliverables as small bars ("Posts 9 / 12"). Short is amber
 *     while the month runs and red once it has closed. A bar opens the tasks it
 *     counted and the adjustments, with a ± (and a reason) and the month's own
 *     promised count.
 *   · `DeliverablesEditor` — the retainer's promise: name and number a month.
 *
 * Nothing here makes a task. Delivered is what finished tasks say, and what
 * somebody adjusted by hand, with a reason.
 */

import { useState } from 'react';
import toast from 'react-hot-toast';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { api, ApiError, type ClientHealth, type DeliverableSummary, type RetainerDeliverable } from '@/lib/api-v2';
import { Button } from '@/components/ui/button';
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Field } from '@/components/ui/field';
import { EmptyState, ErrorNote } from '@/components/ui/empty-state';
import { cn } from '@/lib/utils';
import { monthLabel } from '@/lib/retainerBilling';
import { Card } from '@/components/ui/card';

export const HEALTH: Record<ClientHealth, { label: string; dot: string; pill: string }> = {
  GREEN: { label: 'Green', dot: 'bg-success', pill: 'border-success/40 bg-success-tint text-primary' },
  AMBER: { label: 'Amber', dot: 'bg-warning', pill: 'border-warning/40 bg-warning-tint text-warning-ink' },
  RED: { label: 'Red', dot: 'bg-danger', pill: 'border-danger/40 bg-danger-tint text-danger' },
};

/** "2026-10" → "October 2026", in the words the billing screens use. */
const monthShort = monthLabel;

// ── The contract, in the header ─────────────────────────────────────────────

export function ContractLine({
  retainerId,
  contractUrl,
  canEdit,
  onSaved,
}: {
  retainerId: string;
  contractUrl: string | null | undefined;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(contractUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.retainers.setContract(retainerId, value.trim() || null);
      toast.success(value.trim() ? 'Contract link saved' : 'Contract link removed');
      setEditing(false);
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the link');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <span data-contract={contractUrl ? 'linked' : 'missing'}>
        Contract:{' '}
        {contractUrl ? (
          <a href={contractUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline-offset-2 hover:underline">
            open
          </a>
        ) : (
          <span className="font-medium text-warning-ink">missing</span>
        )}
        {canEdit && (
          <button
            type="button"
            onClick={() => {
              setValue(contractUrl ?? '');
              setEditing(true);
            }}
            className="ml-1 rounded-sm text-secondary underline-offset-2 outline-none hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {contractUrl ? 'change' : 'add link'}
          </button>
        )}
      </span>
      {editing && (
        <Modal open title="Contract link" description="The signed contract, as a link (a Google Drive address, for example). Flowzen does not keep the file." onClose={() => setEditing(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <ModalBody className="space-y-3">
              {error && <ErrorNote>{error}</ErrorNote>}
              <Field label="Link" value={value} onChange={setValue} placeholder="https://drive.google.com/…" />
            </ModalBody>
            <ModalFooter>
              {contractUrl && (
                <Button type="button" variant="ghost" onClick={() => setValue('')} disabled={busy}>
                  Clear
                </Button>
              )}
              <Button type="button" variant="ghost" onClick={() => setEditing(false)} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={busy}>
                Save
              </Button>
            </ModalFooter>
          </form>
        </Modal>
      )}
    </>
  );
}

// ── The last six months ─────────────────────────────────────────────────────

export function HealthDots({
  months,
  onPick,
}: {
  months: { month: string; health?: ClientHealth | null; healthNote?: string | null }[];
  onPick?: (month: string) => void;
}) {
  const last = [...months].sort((a, b) => b.month.localeCompare(a.month)).slice(0, 6).reverse();
  if (last.length === 0) return null;
  return (
    <span className="inline-flex items-center gap-1" aria-label="Client health, the last six months" data-health-dots>
      {last.map((m) => {
        const words = `${monthShort(m.month)}: ${m.health ? HEALTH[m.health].label : 'not set'}${m.healthNote ? ` — ${m.healthNote}` : ''}`;
        return (
          <button
            key={m.month}
            type="button"
            title={words}
            aria-label={words}
            data-health={m.health ?? 'none'}
            onClick={() => onPick?.(m.month)}
            className={cn(
              'h-2.5 w-2.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
              m.health ? HEALTH[m.health].dot : 'border border-border bg-white',
            )}
          />
        );
      })}
    </span>
  );
}

// ── One month: health and deliverables ──────────────────────────────────────

export function MonthHealthPanel({
  retainerId,
  month,
  closed,
  health,
  healthNote,
  healthSetBy,
  deliverables,
  promiseCount,
  onChanged,
  onEditDeliverables,
  open,
  onOpen,
}: {
  retainerId: string;
  month: string;
  closed: boolean;
  health: ClientHealth | null;
  healthNote: string | null;
  healthSetBy: { name: string } | null;
  deliverables: DeliverableSummary[];
  /** How many deliverables the retainer promises — for the "set them up" line. */
  promiseCount: number;
  onChanged: () => void;
  onEditDeliverables: () => void;
  /**
   * Which deliverable's detail is open — held by the page, so it stays open
   * through the reload an adjustment causes.
   */
  open: string | null;
  onOpen: (deliverableId: string | null) => void;
}) {
  const [note, setNote] = useState(healthNote ?? '');
  const [saving, setSaving] = useState<ClientHealth | 'note' | null>(null);
  const setOpen = onOpen;

  const setHealth = async (h: ClientHealth | null) => {
    setSaving(h ?? 'note');
    try {
      await api.retainers.setHealth(retainerId, month, h, h ? note.trim() || null : null);
      toast.success(h ? `${monthShort(month)} marked ${HEALTH[h].label}` : 'Health cleared');
      onChanged();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not save that');
    } finally {
      setSaving(null);
    }
  };

  return (
    <Card padding="none" className="mb-5" data-month-health>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="eyebrow">Client health</span>
          <div role="group" aria-label="Client health this month" className="flex gap-1.5">
            {(['GREEN', 'AMBER', 'RED'] as const).map((h) => (
              <button
                key={h}
                type="button"
                aria-pressed={health === h}
                disabled={saving !== null}
                onClick={() => void setHealth(health === h ? null : h)}
                className={cn(
                  'rounded-full border px-3 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-60',
                  health === h ? HEALTH[h].pill : 'border-border text-secondary hover:bg-subtle',
                )}
              >
                {HEALTH[h].label}
              </button>
            ))}
          </div>
          {!health && <span className="text-micro text-secondary">Not set for {monthShort(month)}</span>}
          {health && healthSetBy && <span className="text-micro text-secondary">set by {healthSetBy.name}</span>}
        </div>
        <form
          className="flex min-w-0 flex-1 items-center gap-2 sm:max-w-md"
          onSubmit={(e) => {
            e.preventDefault();
            if (health) void setHealth(health);
          }}
        >
          <input
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, 140))}
            placeholder={health ? 'One line, like “Unhappy with reel turnaround”' : 'Pick a colour, then a note if it helps'}
            disabled={!health}
            aria-label="Health note"
            className="min-w-0 flex-1 rounded-lg border border-border bg-white px-3 py-1.5 text-xs text-body outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25 disabled:bg-subtle/40"
          />
          {health && note.trim() !== (healthNote ?? '') && (
            <Button type="submit" size="sm" variant="secondary" loading={saving === health}>
              Save note
            </Button>
          )}
        </form>
      </div>

      <div className="px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="eyebrow">Deliverables · promised vs delivered</span>
          <button
            type="button"
            onClick={onEditDeliverables}
            className="inline-flex items-center gap-1 rounded-sm text-micro font-medium text-secondary underline-offset-2 outline-none hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <Pencil className="h-3 w-3" aria-hidden="true" /> {promiseCount ? 'Edit what is promised' : 'Set what is promised'}
          </button>
        </div>
        {deliverables.length === 0 ? (
          <p className="text-xs text-secondary">
            {promiseCount
              ? `Nothing promised for ${monthShort(month)}. New deliverables count from the month they are added.`
              : 'No deliverables yet. Say what the client gets each month (“Posts 12, Reels 4”), and tag tasks to count them.'}
          </p>
        ) : (
          <ul className="flex flex-wrap gap-x-5 gap-y-2" data-deliverables>
            {deliverables.map((d) => {
              const pct = d.promised > 0 ? Math.min(100, Math.round((d.delivered / d.promised) * 100)) : d.delivered > 0 ? 100 : 0;
              const tone = !d.short ? 'bg-success' : closed ? 'bg-danger' : 'bg-warning';
              return (
                <li key={d.deliverableId}>
                  <button
                    type="button"
                    onClick={() => setOpen(open === d.deliverableId ? null : d.deliverableId)}
                    aria-expanded={open === d.deliverableId}
                    data-deliverable={d.name}
                    data-short={d.short ? (closed ? 'late' : 'yes') : 'no'}
                    className="group flex w-40 flex-col items-start gap-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <span className="text-sm text-primary">
                      {d.name}{' '}
                      <span className={cn('tabular-nums font-semibold', d.short ? (closed ? 'text-danger' : 'text-warning-ink') : 'text-primary')}>
                        {d.delivered} / {d.promised}
                      </span>
                    </span>
                    <span className="h-1.5 w-full overflow-hidden rounded-full bg-subtle" aria-hidden="true">
                      <span className={cn('block h-full rounded-full', tone)} style={{ width: `${pct}%` }} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {open && deliverables.some((x) => x.deliverableId === open) && (
          <DeliverableDetail
            retainerId={retainerId}
            month={month}
            d={deliverables.find((x) => x.deliverableId === open)!}
            onChanged={onChanged}
          />
        )}
      </div>
    </Card>
  );
}

function DeliverableDetail({
  retainerId,
  month,
  d,
  onChanged,
}: {
  retainerId: string;
  month: string;
  d: DeliverableSummary;
  onChanged: () => void;
}) {
  const [delta, setDelta] = useState('');
  const [reason, setReason] = useState('');
  const [promised, setPromised] = useState(String(d.promised));
  const [busy, setBusy] = useState<'adjust' | 'promise' | null>(null);

  const adjust = async () => {
    const n = Number(delta);
    if (!Number.isInteger(n) || n === 0) {
      toast.error('A whole number, + or −, not 0');
      return;
    }
    setBusy('adjust');
    try {
      await api.retainers.adjustDelivered(retainerId, month, d.deliverableId, n, reason.trim());
      toast.success('Adjusted');
      setDelta('');
      setReason('');
      onChanged();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not adjust');
    } finally {
      setBusy(null);
    }
  };

  const savePromise = async () => {
    const n = Number(promised);
    if (!Number.isInteger(n) || n < 0) {
      toast.error('A whole number, 0 or more');
      return;
    }
    setBusy('promise');
    try {
      await api.retainers.setMonthPromise(retainerId, month, d.deliverableId, n);
      toast.success(`${monthShort(month)} now promises ${n}`);
      onChanged();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not save that');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mt-3 rounded-card border border-border bg-subtle/40 p-3 text-sm" data-deliverable-detail={d.name}>
      <p className="mb-2 font-medium text-primary">
        {d.name}: {d.done} from finished tasks{d.adjusted ? ` ${d.adjusted > 0 ? '+' : '−'} ${Math.abs(d.adjusted)} adjusted` : ''} = {d.delivered} of {d.promised}
      </p>
      {d.tasks.length === 0 ? (
        <EmptyState size="sm" title="No finished task counts towards it yet." hint={`Tag a task with “${d.name}” and it counts once it is done.`} />
      ) : (
        <ul className="space-y-0.5 text-xs text-body">
          {d.tasks.map((t) => (
            <li key={t.id}>
              <a href={`/my-work?task=${t.id}`} className="hover:underline">
                {t.title}
              </a>
              {t.qty > 1 && <span className="text-secondary"> ×{t.qty}</span>}
            </li>
          ))}
        </ul>
      )}
      {d.adjustments.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-secondary">
          {d.adjustments.map((a) => (
            <li key={a.id}>
              <span className="tabular-nums font-medium text-body">{a.delta > 0 ? `+${a.delta}` : a.delta}</span> — {a.reason}
              {a.createdBy ? ` · ${a.createdBy.name}` : ''}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label className="text-xs text-secondary">
          ±
          <input
            value={delta}
            onChange={(e) => setDelta(e.target.value.replace(/[^\d-]/g, '').slice(0, 4))}
            inputMode="numeric"
            aria-label="Adjust by"
            placeholder="+1"
            className="ml-1 w-14 rounded-lg border border-border bg-white px-2 py-1 text-xs text-body outline-none focus-visible:border-primary"
          />
        </label>
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value.slice(0, 200))}
          aria-label="Why"
          placeholder="Why (done outside Flowzen, posted by the client…)"
          className="min-w-0 flex-1 rounded-lg border border-border bg-white px-2 py-1 text-xs text-body outline-none focus-visible:border-primary"
        />
        <Button size="sm" variant="secondary" loading={busy === 'adjust'} disabled={!delta || reason.trim().length < 3} onClick={() => void adjust()}>
          Adjust
        </Button>
        <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
        <label className="text-xs text-secondary">
          Promised this month
          <input
            value={promised}
            onChange={(e) => setPromised(e.target.value.replace(/\D/g, '').slice(0, 3))}
            inputMode="numeric"
            aria-label="Promised this month"
            className="ml-1 w-12 rounded-lg border border-border bg-white px-2 py-1 text-xs text-body outline-none focus-visible:border-primary"
          />
        </label>
        <Button size="sm" variant="ghost" loading={busy === 'promise'} disabled={promised === String(d.promised)} onClick={() => void savePromise()}>
          Save
        </Button>
      </div>
    </div>
  );
}

// ── The retainer's promise ──────────────────────────────────────────────────

export function DeliverablesEditor({
  retainerId,
  initial,
  onClose,
  onSaved,
}: {
  retainerId: string;
  initial: RetainerDeliverable[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [rows, setRows] = useState<{ id?: string; name: string; perMonth: string }[]>(
    initial.length ? initial.map((d) => ({ id: d.id, name: d.name, perMonth: String(d.perMonth) })) : [{ name: '', perMonth: '' }],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (i: number, change: Partial<(typeof rows)[number]>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...change } : x)));

  const save = async () => {
    const list = rows.filter((r) => r.name.trim() || r.perMonth.trim());
    if (list.some((r) => !r.name.trim() || !/^\d+$/.test(r.perMonth))) {
      setError('Each line needs a name and a number a month.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.retainers.saveDeliverables(
        retainerId,
        list.map((r) => ({ ...(r.id ? { id: r.id } : {}), name: r.name.trim(), perMonth: Number(r.perMonth) })),
      );
      toast.success(res.added ? `Saved. ${res.added === 1 ? 'The new one counts' : 'The new ones count'} from this month.` : 'Saved');
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title="What the client is promised"
      description="Each month copies these when it opens. Changing a number here leaves months already open as they are. Edit a month on its own card. Removing one keeps its history."
      onClose={onClose}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <ModalBody className="space-y-2">
          {error && <ErrorNote>{error}</ErrorNote>}
          {rows.map((r, i) => (
            <div key={r.id ?? `new-${i}`} className="flex items-center gap-2" data-deliverable-row>
              <input
                value={r.name}
                onChange={(e) => set(i, { name: e.target.value.slice(0, 60) })}
                placeholder="Posts"
                aria-label="Deliverable"
                className="min-w-0 flex-1 rounded-input border border-border bg-white px-3 py-2 text-sm text-body outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25"
              />
              <input
                value={r.perMonth}
                onChange={(e) => set(i, { perMonth: e.target.value.replace(/\D/g, '').slice(0, 3) })}
                placeholder="12"
                inputMode="numeric"
                aria-label="A month"
                className="w-20 rounded-input border border-border bg-white px-3 py-2 text-sm tabular-nums text-body outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25"
              />
              <span className="w-14 text-micro text-secondary">a month</span>
              <button
                type="button"
                onClick={() => setRows((x) => x.filter((_, j) => j !== i))}
                aria-label={`Remove ${r.name || 'this line'}`}
                className="rounded-sm p-1 text-secondary outline-none hover:text-danger focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          <Button type="button" size="sm" variant="ghost" icon={Plus} onClick={() => setRows((x) => [...x, { name: '', perMonth: '' }])} disabled={rows.length >= 20}>
            Add a deliverable
          </Button>
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            Save
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
