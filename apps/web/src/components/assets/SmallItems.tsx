'use client';

/**
 * Small items — SD cards, batteries, cables, gaffer tape — counted, not
 * stickered (small items and scan plan).
 *
 * One line per TYPE: how many are in the cupboard, and for things that come
 * back, who has how many. Anyone signed in sees this (the crew needs "who has
 * the spare batteries?") and takes / puts back for themselves on the item's
 * own page, which is what a scanned shelf sticker opens. The asset managers
 * also create types, add stock and print stickers here.
 */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, Plus, Printer } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError, type StockItemInput, type StockItemRow, type StockKind } from '@/lib/api-v2';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorNote, Note } from '@/components/ui/empty-state';
import { Field, FieldSelect } from '@/components/ui/field';
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { CATEGORY_OPTIONS, assetCategoryLabel } from '@/lib/assets';

export const STOCK_KIND_OPTIONS: { value: StockKind; label: string }[] = [
  { value: 'RETURNS', label: 'Comes back (cards, batteries, cables)' },
  { value: 'USED_UP', label: 'Gets used up (tape, cable ties, AA cells)' },
];

/** "Ravi 2 · Asha 1", or nobody. */
export const holdersLine = (holders: StockItemRow['holders']) => holders.map((h) => `${h.name} ${h.qty}`).join(' · ');

export function SmallItems() {
  const router = useRouter();
  const qc = useQueryClient();
  const [archived, setArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState<StockItemRow | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['assets', 'small', archived],
    queryFn: () => api.assets.small.list(archived),
  });

  const reload = () => void qc.invalidateQueries({ queryKey: ['assets'] });
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (isPending) {
    return (
      <div className="mt-4 space-y-3" aria-busy="true">
        <Skeleton className="h-16 w-full rounded-card" />
        <Skeleton className="h-16 w-full rounded-card" />
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="mt-4">
        <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load the small items.'}</ErrorNote>
        <Button size="sm" className="mt-2" onClick={() => void refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  const items = data.data;
  const canManage = data.canManage;

  return (
    <div className="mt-4 space-y-3" data-testid="small-items">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-secondary">
          Cards, batteries and cables: each kind has a count, with no sticker per item. Scan the shelf sticker, or open one, to take or put back.
        </p>
        {canManage && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-2 text-xs text-secondary">
              <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} className="h-4 w-4 rounded border-border" />
              Archived
            </label>
            {picked.size > 0 && (
              <Button size="sm" icon={Printer} onClick={() => router.push(`/assets/stickers?small=${[...picked].join(',')}`)}>
                Print stickers ({picked.size})
              </Button>
            )}
            <Button size="sm" variant="primary" icon={Plus} onClick={() => setCreating(true)}>
              New small item
            </Button>
          </div>
        )}
      </div>

      {items.length === 0 ? (
        <EmptyState
          icon={Boxes}
          title={archived ? 'Nothing archived' : 'No small items yet'}
          hint={
            archived
              ? 'A small item you archive waits here, and can be brought back.'
              : 'SD cards, batteries and cables: one line each, with how many are in the cupboard and who has the rest.'
          }
          action={
            canManage && !archived ? (
              <Button size="sm" variant="primary" icon={Plus} onClick={() => setCreating(true)}>
                New small item
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border bg-white" data-testid="small-list">
          {items.map((i) => (
            <li key={i.id} className="flex items-start gap-3 p-4">
              {canManage && (
                <input
                  type="checkbox"
                  checked={picked.has(i.id)}
                  onChange={() => toggle(i.id)}
                  aria-label={`Pick ${i.name} for stickers`}
                  className="mt-1 h-4 w-4 shrink-0 rounded border-border"
                />
              )}
              <button type="button" onClick={() => router.push(`/assets/small/${i.id}`)} className="min-w-0 flex-1 text-left">
                <p className="flex items-center gap-2 text-sm font-semibold text-primary">
                  {i.low && <span className="h-2 w-2 shrink-0 rounded-full bg-warning" aria-label="Running low" title="Running low" />}
                  {i.name}
                </p>
                <p className="mt-0.5 text-xs text-secondary">
                  {[assetCategoryLabel(i.category), i.kind === 'USED_UP' ? 'Gets used up' : null, i.location].filter(Boolean).join(' · ')}
                </p>
                {i.holders.length > 0 && <p className="mt-0.5 text-xs text-body">With {holdersLine(i.holders)}</p>}
              </button>
              <div className="shrink-0 text-right">
                <p className={cn('text-lg font-semibold tabular-nums', i.low ? 'text-warning-ink' : 'text-primary')}>{i.onHand}</p>
                <p className="text-micro text-secondary">in the cupboard</p>
                {canManage && !archived && (
                  <Button size="sm" className="mt-1.5" onClick={() => setAdding(i)}>
                    Add stock
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {creating && (
        <SmallItemModal
          onClose={() => setCreating(false)}
          onSaved={(saved) => {
            setCreating(false);
            reload();
            router.push(`/assets/small/${saved.id}`);
          }}
        />
      )}
      {adding && (
        <QtyModal
          title={`Add stock · ${adding.name}`}
          label="How many did you buy?"
          saveLabel="Add"
          max={data.limits.qty}
          onClose={() => setAdding(null)}
          onSave={async (qty, note) => {
            await api.assets.small.add(adding.id, qty, note);
            toast.success(`${qty} added`);
            setAdding(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

/** How many, and an optional note — every take, put-back and add asks just this. */
export function QtyModal({
  title,
  label,
  saveLabel,
  max,
  hint,
  noteLabel = 'Note (optional)',
  noteRequired = false,
  allowZero = false,
  initial = '1',
  extra,
  onClose,
  onSave,
}: {
  title: string;
  label: string;
  saveLabel: string;
  max: number;
  hint?: string;
  noteLabel?: string;
  noteRequired?: boolean;
  allowZero?: boolean;
  initial?: string;
  /** Anything to show above the number (a person picker). */
  extra?: React.ReactNode;
  onClose: () => void;
  onSave: (qty: number, note: string | null) => Promise<void>;
}) {
  const [qty, setQty] = useState(initial);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const n = Number(qty);
  const valid = Number.isInteger(n) && n >= (allowZero ? 0 : 1) && n <= max && (!noteRequired || note.trim().length > 0);

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(n, note.trim() || null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save that');
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={title}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <ModalBody className="space-y-4">
          {error && <ErrorNote onDismiss={() => setError(null)}>{error}</ErrorNote>}
          {extra}
          <Field label={label} type="number" value={qty} onChange={setQty} hint={hint ?? `${allowZero ? 0 : 1} to ${max}`} min={allowZero ? "0" : "1"} max={String(max)} />
          <Field label={noteLabel} value={note} onChange={setNote} required={noteRequired} />
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!valid}>
            {saveLabel}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}

/** A new small item type, or an edit of one. */
export function SmallItemModal({
  item,
  onClose,
  onSaved,
}: {
  item?: StockItemRow;
  onClose: () => void;
  onSaved: (saved: StockItemRow) => void;
}) {
  const [name, setName] = useState(item?.name ?? '');
  const [category, setCategory] = useState(item?.category ?? 'ACCESSORY');
  const [kind, setKind] = useState<StockKind>(item?.kind ?? 'RETURNS');
  const [location, setLocation] = useState(item?.location ?? '');
  const [warnBelow, setWarnBelow] = useState(item?.warnBelow != null ? String(item.warnBelow) : '');
  const [onHand, setOnHand] = useState('');
  const [photoUrl, setPhotoUrl] = useState(item?.photoUrl ?? '');
  const [notes, setNotes] = useState(item?.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setError(null), [name, kind]);

  const save = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    setError(null);
    const body: StockItemInput = {
      name: name.trim(),
      category,
      kind,
      location: location.trim() || null,
      photoUrl: photoUrl.trim() || null,
      notes: notes.trim() || null,
      warnBelow: warnBelow.trim() ? Number(warnBelow) : null,
    };
    try {
      const saved = item
        ? await api.assets.small.update(item.id, body)
        : await api.assets.small.create({ ...body, ...(onHand.trim() ? { onHand: Number(onHand) } : {}) });
      onSaved(saved);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save this');
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={item ? `Edit · ${item.name}` : 'New small item'}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <ModalBody className="space-y-4">
          {error && <ErrorNote onDismiss={() => setError(null)}>{error}</ErrorNote>}
          {!item && <Note>One line for the whole pile, such as “SD card 64GB”, not each card. No sticker number and no price.</Note>}
          <Field label="What is it" value={name} onChange={setName} required placeholder="SD card 64GB" />
          <FieldSelect label="Category" value={category} onChange={setCategory} options={CATEGORY_OPTIONS} />
          <FieldSelect label="Does it come back?" value={kind} onChange={(v) => setKind(v as StockKind)} options={STOCK_KIND_OPTIONS} />
          <Field label="Where it’s kept" value={location} onChange={setLocation} placeholder="Cupboard B, top shelf" />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {!item && <Field label="In the cupboard now" type="number" value={onHand} onChange={setOnHand} hint="Up to 50; add more after" />}
            <Field label="Warn me below" type="number" value={warnBelow} onChange={setWarnBelow} hint="Empty for no warning" />
          </div>
          <Field label="Photo (link)" value={photoUrl} onChange={setPhotoUrl} placeholder="https://" />
          <Field label="Anything else" value={notes} onChange={setNotes} textarea rows={2} />
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!name.trim()}>
            {item ? 'Save' : 'Add it'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
