'use client';

/**
 * My kit — the company kit I hold, and what I have told the asset manager
 * (assets self-service plan).
 *
 * Everyone has this tab. From here a person can:
 *   · add company kit they have that is not on the register yet (the basics —
 *     no prices; the asset manager confirms it);
 *   · report a problem with something they hold, or say they have handed it
 *     back (it stays with them until the manager confirms it is back);
 *   · during a stock check, tick each item: still with me, or not with me.
 *
 * The server checks every one of these is about kit they hold now.
 */

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ClipboardCheck, Package, Plus } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError, type AssetReportBody, type AssetRequestRow, type MyKitItem, type MyKitSmallItem } from '@/lib/api-v2';
import { QtyModal } from '@/components/assets/SmallItems';
import { Badge, type Tone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorNote, Note } from '@/components/ui/empty-state';
import { Field, FieldSelect } from '@/components/ui/field';
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { CATEGORY_OPTIONS, CONDITION_OPTIONS, assetCategoryLabel, dueLabel, shortDate } from '@/lib/assets';

export const REQUEST_KIND_LABEL: Record<AssetRequestRow['kind'], string> = {
  NEW_KIT: 'New kit',
  PROBLEM: 'Problem',
  RETURN: 'Hand-back',
  NOT_WITH_ME: 'Not with me',
};

export const REQUEST_STATUS: Record<AssetRequestRow['status'], { label: string; tone: Tone }> = {
  OPEN: { label: 'Waiting to confirm', tone: 'warn' },
  DONE: { label: 'Done', tone: 'good' },
  REFUSED: { label: 'Refused', tone: 'bad' },
};

export const PROBLEM_LABEL = { DAMAGED: 'Damaged', NOT_WORKING: 'Not working' } as const;

/** What a request is about, in words. */
export const requestSubject = (r: AssetRequestRow) => (r.asset ? `${r.asset.tag} — ${r.asset.name}` : (r.name ?? 'Kit'));

/** The item is any register asset they hold — My kit's row, or the asset page's. */
export type ReportMode = { kind: AssetReportBody['kind']; item?: Pick<MyKitItem, 'id' | 'tag' | 'name'> };
type Mode = ReportMode;

const MODE_TITLE: Record<AssetReportBody['kind'], string> = {
  NEW_KIT: 'Add kit I have',
  PROBLEM: 'Report a problem',
  RETURN: 'Hand it back',
  NOT_WITH_ME: 'Not with me',
};

export function MyKit() {
  const qc = useQueryClient();
  const [mode, setMode] = useState<Mode | null>(null);
  const [ticking, setTicking] = useState<string | null>(null);
  const [puttingBack, setPuttingBack] = useState<MyKitSmallItem | null>(null);
  const { data, isPending, error, refetch } = useQuery({ queryKey: ['assets', 'mine'], queryFn: () => api.assets.mine() });

  const reload = () => {
    void qc.invalidateQueries({ queryKey: ['assets'] });
    void qc.invalidateQueries({ queryKey: ['notifications'] });
  };

  const stillWithMe = async (item: MyKitItem) => {
    setTicking(item.id);
    try {
      await api.assets.stillWithMe(item.id);
      toast.success(`${item.tag} confirmed`);
      reload();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not save that');
    } finally {
      setTicking(null);
    }
  };

  if (isPending) {
    return (
      <div className="mt-4 space-y-3" aria-busy="true">
        <Skeleton className="h-20 w-full rounded-card" />
        <Skeleton className="h-20 w-full rounded-card" />
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="mt-4">
        <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load your kit.'}</ErrorNote>
        <Button size="sm" className="mt-2" onClick={() => void refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  const { held, check, requests } = data;
  const smallItems = data.smallItems ?? [];
  const open = requests.filter((r) => r.status === 'OPEN').length;

  return (
    <div className="mt-4 space-y-8" data-testid="my-kit">
      <section aria-labelledby="kit-held">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="kit-held" className="text-base font-semibold text-primary">
            The kit I hold
          </h2>
          <Button size="sm" variant="primary" icon={Plus} onClick={() => setMode({ kind: 'NEW_KIT' })} disabled={open >= data.limits.maxOpen}>
            Add kit I have
          </Button>
        </div>

        {check.open && check.pending > 0 && (
          <div className="mb-3">
            <Note tone="warn">
              <span className="font-medium">Stock check:</span> tick each item below as still with you, or not.{' '}
              {check.pending} {check.pending === 1 ? 'item' : 'items'} left.
            </Note>
          </div>
        )}

        {held.length === 0 ? (
          <EmptyState
            icon={Package}
            title="You don’t hold any company kit"
            hint="Have a company laptop, phone or camera that isn’t listed here? Add it, and the asset manager will confirm it."
          />
        ) : (
          <ul className="divide-y divide-border rounded-card border border-border bg-white" data-testid="kit-held">
            {held.map((item) => (
              <li key={item.id} className={cn('flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between', item.needsCheck && 'bg-warning-tint/40')}>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-body">
                    <span className="mr-2 font-mono text-xs text-secondary">{item.tag}</span>
                    {item.name}
                  </p>
                  <p className="mt-0.5 text-xs text-secondary">
                    {[assetCategoryLabel(item.category), [item.make, item.model].filter(Boolean).join(' '), item.serialNumber ? `Serial ${item.serialNumber}` : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  <p className="mt-0.5 text-xs text-secondary">
                    {item.kind === 'BOOKING' ? dueLabel(item.dueAt) : item.since ? `With you since ${shortDate(item.since)}` : null}
                    {item.lastConfirmedAt ? ` · Last confirmed ${shortDate(item.lastConfirmedAt)}` : ''}
                  </p>
                  {item.openRequests.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {item.openRequests.map((k) => (
                        <Badge key={k} tone="warn">
                          {REQUEST_KIND_LABEL[k]}: waiting
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap gap-2 sm:justify-end">
                  {item.needsCheck ? (
                    <>
                      <Button size="sm" variant="primary" icon={CheckCircle2} loading={ticking === item.id} onClick={() => void stillWithMe(item)}>
                        Still with me
                      </Button>
                      <Button size="sm" onClick={() => setMode({ kind: 'NOT_WITH_ME', item })}>
                        Not with me
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="sm" onClick={() => setMode({ kind: 'PROBLEM', item })} disabled={item.openRequests.includes('PROBLEM')}>
                        Report a problem
                      </Button>
                      <Button size="sm" onClick={() => setMode({ kind: 'RETURN', item })} disabled={item.openRequests.includes('RETURN')}>
                        Hand it back
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Small items they took and have not put back (small items and scan plan). */}
      {smallItems.length > 0 && (
        <section aria-labelledby="kit-small">
          <h2 id="kit-small" className="mb-3 text-base font-semibold text-primary">
            Small items I have
          </h2>
          <ul className="divide-y divide-border rounded-card border border-border bg-white" data-testid="kit-small">
            {smallItems.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                <Link href={`/assets/small/${s.id}`} className="min-w-0">
                  <p className="text-sm font-medium text-body">
                    {s.qty} × {s.name}
                  </p>
                  {s.location && <p className="mt-0.5 text-xs text-secondary">Kept in {s.location}</p>}
                </Link>
                <Button size="sm" onClick={() => setPuttingBack(s)}>
                  I put back
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {puttingBack && (
        <QtyModal
          title={`I put back · ${puttingBack.name}`}
          label="How many?"
          saveLabel="Put back"
          max={Math.min(50, puttingBack.qty)}
          initial={String(Math.min(50, puttingBack.qty))}
          onClose={() => setPuttingBack(null)}
          onSave={async (qty, note) => {
            await api.assets.small.putBack(puttingBack.id, qty, note);
            toast.success(`Put back ${qty}`);
            setPuttingBack(null);
            reload();
          }}
        />
      )}

      <section aria-labelledby="kit-requests">
        <h2 id="kit-requests" className="mb-3 text-base font-semibold text-primary">
          My requests
        </h2>
        {requests.length === 0 ? (
          <EmptyState size="sm" title="Nothing asked yet." />
        ) : (
          <ul className="divide-y divide-border rounded-card border border-border bg-white" data-testid="my-requests">
            {requests.map((r) => (
              <li key={r.id} className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="min-w-0 text-sm text-body">
                    <span className="font-medium">{REQUEST_KIND_LABEL[r.kind]}</span>
                    <span className="text-secondary"> · {requestSubject(r)}</span>
                    {r.problem && <span className="text-secondary"> · {PROBLEM_LABEL[r.problem]}</span>}
                  </p>
                  <Badge tone={REQUEST_STATUS[r.status].tone}>{REQUEST_STATUS[r.status].label}</Badge>
                </div>
                <p className="mt-0.5 text-xs text-secondary">Asked {shortDate(r.createdAt)}{r.note ? ` · “${r.note}”` : ''}</p>
                {r.reply && (
                  <p className="mt-1.5 text-sm text-body">
                    <span className="text-secondary">{r.handledBy?.name ?? 'Asset manager'}:</span> {r.reply}
                  </p>
                )}
                {r.status === 'DONE' && r.kind === 'NEW_KIT' && r.assetId && (
                  <Link href={`/assets/${r.assetId}`} className="mt-1 inline-block text-xs font-medium text-primary underline underline-offset-2">
                    On the register now
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {mode && (
        <ReportModal
          mode={mode}
          limits={data.limits}
          onClose={() => setMode(null)}
          onSaved={() => {
            setMode(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

export function ReportModal({
  mode,
  limits,
  onClose,
  onSaved,
}: {
  mode: Mode;
  limits: { name: number; note: number };
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');
  const [make, setMake] = useState('');
  const [model, setModel] = useState('');
  const [serialNumber, setSerialNumber] = useState('');
  const [condition, setCondition] = useState('');
  const [photoUrl, setPhotoUrl] = useState('');
  const [problem, setProblem] = useState<'DAMAGED' | 'NOT_WORKING'>('DAMAGED');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const noteRequired = mode.kind === 'PROBLEM' || mode.kind === 'NOT_WITH_ME';
  const canSave = mode.kind === 'NEW_KIT' ? Boolean(name.trim() && category) : noteRequired ? Boolean(note.trim()) : true;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave || saving) return;
    setSaving(true);
    setError(null);
    const assetId = mode.item?.id ?? '';
    const body: AssetReportBody =
      mode.kind === 'NEW_KIT'
        ? {
            kind: 'NEW_KIT',
            name: name.trim(),
            category,
            make: make.trim() || null,
            model: model.trim() || null,
            serialNumber: serialNumber.trim() || null,
            condition: condition || null,
            photoUrl: photoUrl.trim() || null,
            note: note.trim() || null,
          }
        : mode.kind === 'PROBLEM'
          ? { kind: 'PROBLEM', assetId, problem, note: note.trim() }
          : mode.kind === 'RETURN'
            ? { kind: 'RETURN', assetId, note: note.trim() || null }
            : { kind: 'NOT_WITH_ME', assetId, note: note.trim() };
    try {
      await api.assets.report(body);
      toast.success(mode.kind === 'NEW_KIT' ? 'Sent to the asset manager to confirm' : 'Sent to the asset manager');
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send this');
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={MODE_TITLE[mode.kind]} size={mode.kind === 'NEW_KIT' ? 'md' : 'sm'}>
      <form onSubmit={submit}>
        <ModalBody className="space-y-4">
          {error && <ErrorNote onDismiss={() => setError(null)}>{error}</ErrorNote>}
          {mode.item && (
            <p className="text-sm text-body">
              <span className="mr-2 font-mono text-xs text-secondary">{mode.item.tag}</span>
              {mode.item.name}
            </p>
          )}

          {mode.kind === 'NEW_KIT' && (
            <>
              <p className="text-sm text-secondary">Company kit you have that isn’t on the register. The asset manager confirms it and adds the rest.</p>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="What is it" value={name} onChange={(v) => setName(v.slice(0, limits.name))} required placeholder="MacBook Pro 14" className="sm:col-span-2" />
                <FieldSelect label="Category" value={category} onChange={setCategory} options={[{ value: '', label: 'Pick one' }, ...CATEGORY_OPTIONS]} required />
                <FieldSelect label="Condition" value={condition} onChange={setCondition} options={[{ value: '', label: 'Not sure' }, ...CONDITION_OPTIONS]} />
                <Field label="Make" value={make} onChange={(v) => setMake(v.slice(0, limits.name))} placeholder="Apple" />
                <Field label="Model" value={model} onChange={(v) => setModel(v.slice(0, limits.name))} placeholder="MacBook Pro 14 M3" />
                <Field label="Serial number" value={serialNumber} onChange={(v) => setSerialNumber(v.slice(0, limits.name))} placeholder="On the label underneath" className="sm:col-span-2" />
                <Field label="Photo link" value={photoUrl} onChange={setPhotoUrl} placeholder="https://…" hint="Optional: a link to a photo of it" className="sm:col-span-2" />
              </div>
            </>
          )}

          {mode.kind === 'PROBLEM' && (
            <FieldSelect
              label="What’s wrong"
              value={problem}
              onChange={(v) => setProblem(v as 'DAMAGED' | 'NOT_WORKING')}
              options={[
                { value: 'DAMAGED', label: 'Damaged' },
                { value: 'NOT_WORKING', label: 'Not working' },
              ]}
            />
          )}
          {mode.kind === 'RETURN' && <p className="text-sm text-secondary">It stays with you until the asset manager confirms it is back.</p>}
          {mode.kind === 'NOT_WITH_ME' && <p className="text-sm text-secondary">Where is it, if you know? The asset manager will follow it up.</p>}

          <Field
            label={mode.kind === 'PROBLEM' ? 'What happened' : mode.kind === 'NOT_WITH_ME' ? 'Where it is' : 'A note'}
            value={note}
            onChange={(v) => setNote(v.slice(0, limits.note))}
            textarea
            rows={3}
            required={noteRequired}
          />
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" icon={mode.kind === 'NEW_KIT' ? ClipboardCheck : undefined} loading={saving} disabled={!canSave}>
            {mode.kind === 'RETURN' ? 'I’ve returned it' : 'Send'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
