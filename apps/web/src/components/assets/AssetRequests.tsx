'use client';

/**
 * Requests — what people have reported about the kit they hold, for the asset
 * managers (assets self-service plan). Oldest first; answered ones stay
 * visible for 90 days behind "Show answered".
 *
 *   · New kit: link it to the asset already on the register (matches by serial
 *     first), add it as new (the normal form, prefilled), or refuse it.
 *   · Problem: open a repair (it is checked in from them first), or "No action needed".
 *   · Hand-back: "It's back" runs the normal check-in; "Not received" leaves it with them.
 *   · Not with me: close it with a note once it is followed up.
 */

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Inbox, Link2, Plus } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError, type AssetRequestRow } from '@/lib/api-v2';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorNote } from '@/components/ui/empty-state';
import { Field, FieldSelect } from '@/components/ui/field';
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { NewAssetModal } from '@/components/assets/NewAssetModal';
import { CONDITION_OPTIONS, assetCategoryLabel, assetStatusLabel, shortDate } from '@/lib/assets';
import { PROBLEM_LABEL, REQUEST_KIND_LABEL, REQUEST_STATUS, requestSubject } from './MyKit';

const CHECK_OPTIONS = [
  { value: '0', label: 'Off' },
  { value: '1', label: 'Every month' },
  { value: '2', label: 'Every 2 months' },
  { value: '3', label: 'Every 3 months' },
  { value: '4', label: 'Every 4 months' },
  { value: '6', label: 'Every 6 months' },
  { value: '12', label: 'Every 12 months' },
];

type Answer = {
  request: AssetRequestRow;
  title: string;
  confirm: string;
  /** Which fields the answer asks for. */
  reply: 'required' | 'optional';
  condition?: string;
  vendor?: boolean;
  explain?: string;
  send: (v: { reply: string; condition: string; vendor: string }) => Promise<unknown>;
};

export function AssetRequests() {
  const qc = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [adding, setAdding] = useState<AssetRequestRow | null>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const { data, isPending, error } = useQuery({ queryKey: ['assets', 'requests', showAll], queryFn: () => api.assets.requests(showAll) });

  const reload = () => {
    void qc.invalidateQueries({ queryKey: ['assets'] });
    void qc.invalidateQueries({ queryKey: ['notifications'] });
  };

  const setCheck = async (v: string) => {
    try {
      await api.assets.setCheckMonths(Number(v));
      toast.success(v === '0' ? 'Stock checks are off' : 'Stock check saved');
      reload();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not save that');
    }
  };

  const link = async (r: AssetRequestRow, assetId: string) => {
    setLinking(assetId);
    try {
      await api.assets.acceptRequest(r.id, { linkAssetId: assetId });
      toast.success(`Linked. It is with ${r.user.name} on the register.`);
      reload();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not link it');
    } finally {
      setLinking(null);
    }
  };

  if (isPending) {
    return (
      <div className="mt-4 space-y-3" aria-busy="true">
        <Skeleton className="h-24 w-full rounded-card" />
        <Skeleton className="h-24 w-full rounded-card" />
      </div>
    );
  }
  if (error || !data) return <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load the requests.'}</ErrorNote>;

  return (
    <div className="mt-4 space-y-4" data-testid="asset-requests">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex items-center gap-2 text-sm text-secondary">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} className="h-4 w-4 rounded border-border" />
          Show answered (last 90 days)
        </label>
        <div className="flex items-center gap-2 text-sm text-secondary">
          <span>Stock check</span>
          <div className="w-44">
            <Select value={String(data.checkMonths)} onChange={(v) => void setCheck(v)} options={CHECK_OPTIONS} ariaLabel="How often people check the kit they hold" />
          </div>
        </div>
      </div>

      {data.data.length === 0 ? (
        <EmptyState icon={Inbox} title="No requests waiting" hint="When somebody adds kit they have, reports a problem or hands something back, it shows here." />
      ) : (
        <ul className="space-y-3">
          {data.data.map((r) => (
            <li key={r.id} className="rounded-card border border-border bg-white p-4" data-testid="asset-request">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm text-body">
                    <span className="font-medium">{REQUEST_KIND_LABEL[r.kind]}</span>
                    <span className="text-secondary"> · {r.user.name} · {shortDate(r.createdAt)}</span>
                  </p>
                  <p className="mt-1 text-sm font-medium text-body">
                    {r.asset ? (
                      <Link href={`/assets/${r.asset.id}`} className="hover:text-primary">
                        {requestSubject(r)}
                      </Link>
                    ) : (
                      requestSubject(r)
                    )}
                    {r.problem && <span className="font-normal text-danger"> · {PROBLEM_LABEL[r.problem]}</span>}
                  </p>
                  {r.kind === 'NEW_KIT' && (
                    <p className="mt-0.5 text-xs text-secondary">
                      {[
                        r.category ? assetCategoryLabel(r.category) : null,
                        [r.make, r.model].filter(Boolean).join(' '),
                        r.serialNumber ? `Serial ${r.serialNumber}` : null,
                        r.condition ? `Condition ${r.condition.toLowerCase()}` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                      {r.photoUrl && (
                        <>
                          {' · '}
                          <a href={r.photoUrl} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2">
                            Photo
                          </a>
                        </>
                      )}
                    </p>
                  )}
                  {r.note && <p className="mt-1 text-sm text-body">“{r.note}”</p>}
                </div>
                <Badge tone={REQUEST_STATUS[r.status].tone}>{REQUEST_STATUS[r.status].label}</Badge>
              </div>

              {r.status !== 'OPEN' ? (
                <p className="mt-2 text-xs text-secondary">
                  {r.handledBy?.name ?? 'Answered'} · {r.handledAt ? shortDate(r.handledAt) : ''}
                  {r.reply ? ` · ${r.reply}` : ''}
                </p>
              ) : r.kind === 'NEW_KIT' ? (
                <div className="mt-3 space-y-2">
                  {(r.matches ?? []).length > 0 && (
                    <div className="rounded-lg bg-subtle/60 p-3">
                      <p className="eyebrow mb-2">Already on the register?</p>
                      <ul className="space-y-2">
                        {r.matches!.map((m) => {
                          const holder = m.asset.currentHolder;
                          const where = !holder
                            ? `${assetStatusLabel(m.asset.status)}. It will be handed to ${r.user.name}`
                            : holder.id === r.userId
                              ? `Already with ${r.user.name}`
                              : `With ${holder.name}. It will be handed across to ${r.user.name}`;
                          return (
                            <li key={m.asset.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                              <span className="min-w-0">
                                <span className="mr-2 font-mono text-xs text-secondary">{m.asset.tag}</span>
                                {m.asset.name}
                                {m.reason === 'serial' && <Badge tone="info" className="ml-2">Same serial</Badge>}
                                <span className={holder && holder.id !== r.userId ? 'block text-xs text-warning-ink' : 'block text-xs text-secondary'}>{where}</span>
                              </span>
                              <Button size="sm" icon={Link2} loading={linking === m.asset.id} onClick={() => void link(r, m.asset.id)}>
                                Link to this
                              </Button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="primary" icon={Plus} onClick={() => setAdding(r)}>
                      Add as new
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setAnswer({
                          request: r,
                          title: 'Refuse this report',
                          confirm: 'Refuse',
                          reply: 'required',
                          explain: `${r.user.name} gets one notification with your reason.`,
                          send: ({ reply }) => api.assets.refuseRequest(r.id, reply),
                        })
                      }
                    >
                      Refuse
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="mt-3 flex flex-wrap gap-2">
                  {r.kind === 'PROBLEM' && (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() =>
                          setAnswer({
                            request: r,
                            title: 'Open a repair',
                            confirm: 'Open the repair',
                            reply: 'optional',
                            condition: 'DAMAGED',
                            vendor: true,
                            explain:
                              r.asset?.currentHolder?.id === r.userId
                                ? `It is checked in from ${r.user.name} first, in the condition below, then sent for repair.`
                                : 'It is sent for repair.',
                            send: (v) => api.assets.doneRequest(r.id, { openRepair: true, conditionIn: v.condition, vendor: v.vendor || null, reply: v.reply || null }),
                          })
                        }
                      >
                        Open a repair
                      </Button>
                      <Button
                        size="sm"
                        onClick={() =>
                          setAnswer({
                            request: r,
                            title: 'No action needed',
                            confirm: 'Close it',
                            reply: 'optional',
                            explain: 'The asset is not changed. Change its condition on the asset if it needs it.',
                            send: (v) => api.assets.doneRequest(r.id, { reply: v.reply || null }),
                          })
                        }
                      >
                        No action needed
                      </Button>
                    </>
                  )}
                  {r.kind === 'RETURN' && (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() =>
                          setAnswer({
                            request: r,
                            title: 'It’s back',
                            confirm: 'Check it in',
                            reply: 'optional',
                            condition: 'GOOD',
                            explain: `Checked in from ${r.user.name}. Damaged kit goes to In repair.`,
                            send: (v) => api.assets.doneRequest(r.id, { conditionIn: v.condition, reply: v.reply || null }),
                          })
                        }
                      >
                        It’s back
                      </Button>
                      <Button
                        size="sm"
                        onClick={() =>
                          setAnswer({
                            request: r,
                            title: 'Not received',
                            confirm: 'Tell them',
                            reply: 'required',
                            explain: `It stays with ${r.user.name}, who gets one notification with your note.`,
                            send: ({ reply }) => api.assets.refuseRequest(r.id, reply),
                          })
                        }
                      >
                        Not received
                      </Button>
                    </>
                  )}
                  {r.kind === 'NOT_WITH_ME' && (
                    <Button
                      size="sm"
                      onClick={() =>
                        setAnswer({
                          request: r,
                          title: 'Followed up',
                          confirm: 'Close it',
                          reply: 'optional',
                          explain: 'Hand it to whoever has it, or mark it lost, on the asset itself.',
                          send: (v) => api.assets.doneRequest(r.id, { reply: v.reply || null }),
                        })
                      }
                    >
                      Followed up
                    </Button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {answer && (
        <AnswerModal
          answer={answer}
          onClose={() => setAnswer(null)}
          onDone={() => {
            setAnswer(null);
            reload();
          }}
        />
      )}

      <NewAssetModal
        open={Boolean(adding)}
        onClose={() => setAdding(null)}
        onCreated={() => {
          setAdding(null);
          toast.success('Added to the register and handed over');
          reload();
        }}
        title={adding ? `Add ${adding.name ?? 'this kit'} for ${adding.user.name}` : 'Add as new'}
        saveLabel="Add and hand over"
        prefill={
          adding
            ? {
                name: adding.name,
                category: adding.category,
                make: adding.make,
                model: adding.model,
                serialNumber: adding.serialNumber,
                condition: adding.condition,
                photoUrl: adding.photoUrl,
                notes: adding.note,
              }
            : undefined
        }
        save={adding ? async (body) => (await api.assets.acceptRequest(adding.id, { create: body })) : undefined}
      />
    </div>
  );
}

function AnswerModal({ answer, onClose, onDone }: { answer: Answer; onClose: () => void; onDone: () => void }) {
  const [reply, setReply] = useState('');
  const [condition, setCondition] = useState(answer.condition ?? 'GOOD');
  const [vendor, setVendor] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSave = answer.reply === 'optional' || reply.trim().length >= 3;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave || saving) return;
    setSaving(true);
    setError(null);
    try {
      await answer.send({ reply: reply.trim(), condition, vendor: vendor.trim() });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save this');
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={answer.title}>
      <form onSubmit={submit}>
        <ModalBody className="space-y-4">
          {error && <ErrorNote onDismiss={() => setError(null)}>{error}</ErrorNote>}
          <p className="text-sm text-body">{requestSubject(answer.request)}</p>
          {answer.explain && <p className="text-sm text-secondary">{answer.explain}</p>}
          {answer.condition && <FieldSelect label="Condition it came back in" value={condition} onChange={setCondition} options={CONDITION_OPTIONS} />}
          {answer.vendor && <Field label="Repair shop" value={vendor} onChange={setVendor} placeholder="Optional" />}
          <Field
            label={answer.reply === 'required' ? 'Reason' : 'Note to them (optional)'}
            value={reply}
            onChange={(v) => setReply(v.slice(0, 1000))}
            textarea
            rows={3}
            required={answer.reply === 'required'}
          />
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!canSave}>
            {answer.confirm}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
