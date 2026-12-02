'use client';

/**
 * One small item type — what a scanned shelf or box sticker opens (small items
 * and scan plan). Phone first: the count, "I took" and "I put back" are the
 * first things on the screen and big enough to hit with a thumb.
 *
 * The asset managers also add stock, fix the count, record for somebody else,
 * edit or archive, and print the sticker. Every change is a logged line, and
 * the history is underneath.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Archive, ClipboardList, Minus, Pencil, Plus, Printer, RotateCcw, ScanLine, UserRound } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError, type StockMoveRow } from '@/lib/api-v2';
import { usePageHeader } from '@/hooks/usePageHeader';
import { Button } from '@/components/ui/button';
import { ErrorNote, Note } from '@/components/ui/empty-state';
import { FieldSelect } from '@/components/ui/field';
import { ScreenMessage } from '@/components/ui/screen-message';
import { Skeleton } from '@/components/ui/skeleton';
import { QtyModal, SmallItemModal, holdersLine } from '@/components/assets/SmallItems';
import { personOptions } from '@/lib/people';
import { assetCategoryLabel, shortDate } from '@/lib/assets';
import { cn } from '@/lib/utils';

type Dialog = 'take' | 'putBack' | 'add' | 'count' | 'record' | 'edit' | null;

const MOVE_WORDS: Record<StockMoveRow['kind'], string> = {
  ADD: 'Added',
  TAKE: 'Took',
  PUT_BACK: 'Put back',
  USED: 'Used',
  LOST: 'Lost',
  COUNT_FIX: 'Counted the cupboard:',
};

export default function SmallItemPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const qc = useQueryClient();
  const [dialog, setDialog] = useState<Dialog>(null);
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['assets', 'small', 'one', id],
    queryFn: () => api.assets.small.get(id),
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
  });

  usePageHeader(data?.data.name ?? 'Small item', data ? 'Small item' : '');

  const reload = () => {
    void qc.invalidateQueries({ queryKey: ['assets'] });
  };
  const done = (msg: string) => {
    toast.success(msg);
    setDialog(null);
    reload();
  };

  if (isPending) {
    return (
      <div className="page-shell space-y-3" aria-busy="true">
        <Skeleton className="h-32 w-full rounded-card" />
        <Skeleton className="h-14 w-full rounded-card" />
      </div>
    );
  }
  if (error instanceof ApiError && error.status === 404) {
    // What a wrong or old sticker opens: calm, and nothing else.
    return (
      <ScreenMessage
        icon={ScanLine}
        title="This sticker isn’t in Flowzen any more"
        message="The item it was for has been removed."
        actions={[{ label: 'Small items', href: '/assets?tab=small', primary: true }]}
      />
    );
  }
  if (error || !data) {
    return (
      <div className="page-shell">
        <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load this.'}</ErrorNote>
        <Button size="sm" className="mt-2" onClick={() => void refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  const item = data.data;
  const canManage = data.canManage;
  const max = data.limits.qty;
  const comesBack = item.kind === 'RETURNS';

  const archive = async (archived: boolean) => {
    try {
      await api.assets.small.update(item.id, { archived });
      done(archived ? 'Archived' : 'Back in use');
      if (archived) router.push('/assets?tab=small');
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not save that');
    }
  };

  return (
    <div className="page-shell mx-auto max-w-2xl">
      <Link href="/assets?tab=small" className="mb-4 inline-flex items-center gap-1.5 text-xs font-medium text-secondary hover:text-primary">
        <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} /> Small items
      </Link>

      {item.archived && (
        <div className="mb-4">
          <Note tone="warn">Archived. Nobody can take or put back until it is brought back.</Note>
        </div>
      )}

      {/* The count and the two thumb buttons: what a scan is for. */}
      <section className="rounded-card border border-border bg-white p-5" data-testid="small-item">
        <h1 className="text-2xl font-semibold tracking-tight text-primary">{item.name}</h1>
        <p className="mt-1 text-xs text-secondary">
          {[assetCategoryLabel(item.category), comesBack ? 'Comes back' : 'Gets used up', item.location].filter(Boolean).join(' · ')}
        </p>

        <div className="mt-5 flex items-end gap-6">
          <div>
            <p className={cn('text-4xl font-semibold tabular-nums', item.low ? 'text-warning-ink' : 'text-primary')} data-testid="on-hand">
              {item.onHand}
            </p>
            <p className="text-xs text-secondary">in the cupboard{item.low && item.warnBelow != null ? ` · running low (warn below ${item.warnBelow})` : ''}</p>
          </div>
          {comesBack && (
            <div>
              <p className="text-4xl font-semibold tabular-nums text-body" data-testid="mine">
                {item.mine}
              </p>
              <p className="text-xs text-secondary">with you</p>
            </div>
          )}
        </div>

        {!item.archived && (
          <div className={cn('mt-5 grid gap-3', comesBack ? 'grid-cols-2' : 'grid-cols-1')}>
            <Button variant="primary" icon={Minus} fullWidth onClick={() => setDialog('take')} disabled={item.onHand === 0}>
              I took
            </Button>
            {comesBack && (
              <Button icon={Plus} fullWidth onClick={() => setDialog('putBack')} disabled={item.mine === 0}>
                I put back
              </Button>
            )}
          </div>
        )}

        {comesBack && (
          <p className="mt-4 text-sm text-body">
            <span className="text-secondary">With people: </span>
            {item.holders.length > 0 ? holdersLine(item.holders) : 'nobody'}
          </p>
        )}
        {item.notes && <p className="mt-2 text-sm text-secondary">{item.notes}</p>}
        {item.photoUrl && (
          <a href={item.photoUrl} target="_blank" rel="noreferrer" className="mt-2 inline-block text-xs font-medium text-primary underline underline-offset-2">
            Photo
          </a>
        )}
      </section>

      {canManage && (
        <section className="mt-4 flex flex-wrap gap-2" aria-label="For the asset manager">
          {item.archived ? (
            <Button size="sm" icon={RotateCcw} onClick={() => void archive(false)}>
              Bring it back
            </Button>
          ) : (
            <>
              <Button size="sm" icon={Plus} onClick={() => setDialog('add')}>
                Add stock
              </Button>
              <Button size="sm" icon={ClipboardList} onClick={() => setDialog('count')}>
                Fix the count
              </Button>
              <Button size="sm" icon={UserRound} onClick={() => setDialog('record')}>
                Record for someone
              </Button>
              <Button size="sm" icon={Printer} onClick={() => router.push(`/assets/stickers?small=${item.id}`)}>
                Print sticker
              </Button>
              <Button size="sm" icon={Pencil} onClick={() => setDialog('edit')}>
                Edit
              </Button>
              <Button size="sm" variant="danger" icon={Archive} onClick={() => void archive(true)}>
                Archive
              </Button>
            </>
          )}
        </section>
      )}

      <section className="mt-6" aria-labelledby="history">
        <h2 id="history" className="mb-2 text-base font-semibold text-primary">
          History
        </h2>
        {item.moves.length === 0 ? (
          <p className="text-sm text-secondary">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-card border border-border bg-white" data-testid="moves">
            {item.moves.map((m) => (
              <li key={m.id} className="px-4 py-3 text-sm">
                <p className="text-body">
                  <span className="font-medium">{m.user?.name ?? m.by.name}</span> {MOVE_WORDS[m.kind].toLowerCase()} {m.qty}
                  {m.user && m.by.id !== m.user.id && <span className="text-secondary"> · recorded by {m.by.name}</span>}
                </p>
                <p className="text-xs text-secondary">
                  {shortDate(m.createdAt)}
                  {m.note ? ` · ${m.note}` : ''}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {dialog === 'take' && (
        <QtyModal
          title={`I took · ${item.name}`}
          label="How many?"
          saveLabel="Take"
          max={Math.min(max, item.onHand)}
          onClose={() => setDialog(null)}
          onSave={async (qty, note) => {
            await api.assets.small.take(item.id, qty, note);
            done(`Took ${qty}`);
          }}
        />
      )}
      {dialog === 'putBack' && (
        <QtyModal
          title={`I put back · ${item.name}`}
          label="How many?"
          saveLabel="Put back"
          max={Math.min(max, item.mine)}
          initial={String(Math.min(item.mine, max))}
          onClose={() => setDialog(null)}
          onSave={async (qty, note) => {
            await api.assets.small.putBack(item.id, qty, note);
            done(`Put back ${qty}`);
          }}
        />
      )}
      {dialog === 'add' && (
        <QtyModal
          title={`Add stock · ${item.name}`}
          label="How many did you buy?"
          saveLabel="Add"
          max={max}
          onClose={() => setDialog(null)}
          onSave={async (qty, note) => {
            await api.assets.small.add(item.id, qty, note);
            done(`${qty} added`);
          }}
        />
      )}
      {dialog === 'count' && (
        <QtyModal
          title={`Fix the count · ${item.name}`}
          label="How many are in the cupboard?"
          saveLabel="Save count"
          max={9999}
          allowZero
          initial={String(item.onHand)}
          hint={`It says ${item.onHand} now`}
          noteLabel="Why it changed"
          noteRequired
          onClose={() => setDialog(null)}
          onSave={async (qty, note) => {
            await api.assets.small.count(item.id, qty, note ?? '');
            done('Count saved');
          }}
        />
      )}
      {dialog === 'record' && <RecordModal itemId={item.id} itemName={item.name} comesBack={comesBack} max={max} onClose={() => setDialog(null)} onDone={done} />}
      {dialog === 'edit' && (
        <SmallItemModal
          item={item}
          onClose={() => setDialog(null)}
          onSaved={() => done('Saved')}
        />
      )}
    </div>
  );
}

/** "Ravi took 2", "Ravi put 2 back", "Ravi lost 1" — recorded by an asset manager. */
function RecordModal({
  itemId,
  itemName,
  comesBack,
  max,
  onClose,
  onDone,
}: {
  itemId: string;
  itemName: string;
  comesBack: boolean;
  max: number;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [team, setTeam] = useState<{ id: string; name: string; dept: string }[]>([]);
  const [userId, setUserId] = useState('');
  const [kind, setKind] = useState<'TAKE' | 'PUT_BACK' | 'LOST'>('TAKE');

  useEffect(() => {
    void api.team
      .members()
      .then((res) => setTeam(res.members))
      .catch(() => {});
  }, []);

  const KIND_OPTIONS = [
    { value: 'TAKE', label: comesBack ? 'Took' : 'Used' },
    ...(comesBack
      ? [
          { value: 'PUT_BACK', label: 'Put back' },
          { value: 'LOST', label: 'Lost (does not go back to the cupboard)' },
        ]
      : []),
  ];

  return (
    <QtyModal
      title={`Record for someone · ${itemName}`}
      label="How many?"
      saveLabel="Record"
      max={max}
      onClose={onClose}
      extra={
        <>
          <FieldSelect label="Who" value={userId} onChange={setUserId} options={personOptions(team)} placeholder="Pick somebody" required />
          <FieldSelect label="What happened" value={kind} onChange={(v) => setKind(v as typeof kind)} options={KIND_OPTIONS} />
        </>
      }
      onSave={async (qty, note) => {
        if (!userId) throw new ApiError('Pick who it was', 400);
        await api.assets.small.record(itemId, { userId, kind, qty, note });
        onDone('Recorded');
      }}
    />
  );
}
