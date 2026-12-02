'use client';

/**
 * The equipment register.
 *
 * Four tabs, and the ORDER is the argument: All, then Out now, then In repair,
 * then Retired. "Out now" sits second because it is the only tab with a clock
 * running on it — the Monday question is not "what do we own" but "what has not
 * come back", and a board you have to go looking for is a board nobody opens.
 *
 * Prices appear only for `money.figures`, and not because this screen hides
 * them: the server does not send them. What the screen does is stop leaving a
 * column of dashes where a number would be, because an empty column reads as
 * missing data rather than as none of your business.
 *
 * Two more tabs (assets self-service plan): **My kit**, everyone's own — the
 * kit they hold and what they have told the asset manager, first for anyone
 * who does not manage assets — and **Requests**, the asset managers' list of
 * what people have reported. `?tab=mine` / `?tab=requests` open them (the
 * bells link there).
 *
 * And **Small items** (small items and scan plan), for everyone: cards,
 * batteries and cables counted rather than stickered, `?tab=small`. An asset
 * manager can tick register rows and print QR stickers for them.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { plural } from '@/lib/utils';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertTriangle, Package, Plus, Printer } from 'lucide-react';
import { api, fileUrl, type AssetAccess, type AssetListItem, type AssetMovementRow, type AssetSummary } from '@/lib/api-v2';
import { usePageHeader } from '@/hooks/usePageHeader';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ExportCsvButton } from '@/components/ui/export-csv-button';
import { Select } from '@/components/ui/select';
import { StatTile } from '@/components/ui/stat-tile';
import { Tabs } from '@/components/ui/tabs';
import { NewAssetModal } from '@/components/assets/NewAssetModal';
import { ImportAssetsModal } from '@/components/assets/ImportAssetsModal';
import { MyKit } from '@/components/assets/MyKit';
import { AssetRequests } from '@/components/assets/AssetRequests';
import { SmallItems } from '@/components/assets/SmallItems';
import { useAuthStore } from '@/stores';
import { canSee } from '@/config/navigation';
import {
  CATEGORY_OPTIONS,
  assetCategoryLabel,
  assetStatusLabel,
  assetTone,
  dueLabel,
  rupees,
  shortDate,
} from '@/lib/assets';

type RegisterTab = 'ALL' | 'OUT' | 'REPAIR' | 'RETIRED';
type Tab = RegisterTab | 'MINE' | 'REQUESTS' | 'SMALL';

const TABS: { key: RegisterTab; label: string }[] = [
  { key: 'ALL', label: 'All' },
  { key: 'OUT', label: 'Out now' },
  { key: 'REPAIR', label: 'In repair' },
  { key: 'RETIRED', label: 'Retired' },
];

export default function AssetsPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const manages = canSee({ needs: 'asset.manage' }, user?.permissions) || user?.preset === 'MANAGEMENT';
  const asked = useSearchParams().get('tab');
  // My kit first for anyone who does not manage assets; the bells open a tab by
  // name. Worked out on every render until a tab is picked, because the signed-in
  // person arrives after the first render — fixed on that render, an asset
  // manager's ?tab=requests became My kit.
  const [picked, setTab] = useState<Tab | null>(null);
  const tab: Tab =
    picked ??
    (asked === 'small' ? 'SMALL' : asked === 'requests' && manages ? 'REQUESTS' : asked === 'mine' || !manages ? 'MINE' : 'ALL');
  const onRegister = tab !== 'MINE' && tab !== 'REQUESTS' && tab !== 'SMALL';
  /** Register rows ticked for stickers (asset managers). */
  const [forStickers, setForStickers] = useState<Set<string>>(new Set());
  const tickForStickers = (id: string) =>
    setForStickers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  /** The register's "Not confirmed in this check" filter (asset managers, during a stock check). */
  const [notConfirmed, setNotConfirmed] = useState(false);
  /** Tab counts, from the register rather than from the filtered rows. */
  const [category, setCategory] = useState('');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);

  /**
   * The register, its tab counts, the summary tiles and what is signed out —
   * one cached query keyed on the filters that actually change the answer.
   *
   * `keepPreviousData` keeps the current rows on screen while a new category
   * or search term is fetched, instead of flashing the empty state between
   * every keystroke.
   */
  const { data, isPending, error: queryError } = useQuery({
    queryKey: ['assets', tab, category, search.trim(), notConfirmed, manages],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const params: Record<string, string> = {};
      if (category) params.category = category;
      if (search.trim()) params.q = search.trim();
      if (tab === 'REPAIR') params.status = 'IN_REPAIR';
      if (notConfirmed) params.notConfirmed = '1';

      const [list, sum, out, requests] = await Promise.all([
        api.assets.listFull(params),
        api.assets.summary(),
        api.assets.outNow(),
        // The Requests tab's count, for the asset managers.
        manages ? api.assets.requests().catch(() => null) : Promise.resolve(null),
      ]);
      return {
        assets: list.data,
        counts: list.counts,
        access: list.access,
        check: list.check ?? { open: false, notConfirmed: 0 },
        summary: sum.data,
        outNow: out,
        openRequests: requests?.open ?? 0,
      };
    },
  });

  const assets: AssetListItem[] = data?.assets ?? [];
  const outNow: AssetMovementRow[] = data?.outNow ?? [];
  const counts = data?.counts ?? { all: 0, out: 0, repair: 0, retired: 0 };
  const summary: AssetSummary | null = data?.summary ?? null;
  const access: AssetAccess = data?.access ?? { canManage: false, canSeeFigures: false };
  const check = data?.check ?? { open: false, notConfirmed: 0 };
  const loading = isPending;
  const error = queryError instanceof Error ? queryError.message : queryError ? 'Could not load the register' : null;

  /** What the create / import flows call once the register has changed. */
  const load = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['assets'] });
  }, [queryClient]);

  // RETIRED covers all three ways an asset leaves — written off, sold, lost.
  // Three separate tabs for three endings nobody looks at daily would be three
  // mostly-empty screens.
  const rows = useMemo(() => {
    if (tab === 'RETIRED') return assets.filter((a) => ['RETIRED', 'SOLD', 'LOST'].includes(a.status));
    if (tab === 'REPAIR') return assets.filter((a) => a.status === 'IN_REPAIR');
    return assets.filter((a) => !['RETIRED', 'SOLD', 'LOST'].includes(a.status));
  }, [assets, tab]);

  usePageHeader('Assets', summary ? `${plural(summary.total, 'item')} on the register` : 'Company equipment');

  const csvParams = new URLSearchParams({ format: 'csv', ...(category ? { category } : {}) });

  return (
    <div className="page-shell">
      <div className="mb-8 flex flex-wrap items-center justify-end gap-2">
        {access.canManage && onRegister && forStickers.size > 0 && (
          <Button size="sm" icon={Printer} onClick={() => router.push(`/assets/stickers?assets=${[...forStickers].join(',')}`)}>
            Print stickers ({forStickers.size})
          </Button>
        )}
        <ExportCsvButton href={fileUrl(`/assets?${csvParams}`)} />
        {access.canManage && (
          <>
            {/* Seeding the register is a one-off hour with a spreadsheet, not
                sixty trips through the form. */}
            <Button size="sm" onClick={() => setImporting(true)}>
              Import
            </Button>
            <Button variant="primary" size="sm" icon={Plus} onClick={() => setCreating(true)}>
              Enter kit
            </Button>
          </>
        )}
      </div>

      {/* The strip. Overdue is the one figure that can turn red, because it is
          the only one that is ever a problem rather than a fact. */}
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {/* Every note describes the number ABOVE it and nothing else. Hanging
            "due for replacement" under the repair count read as a caption for
            it, so one item at the shop was captioned "nothing at the shop". */}
        <StatTile
          label="On the register"
          value={summary?.total ?? '—'}
          note={
            summary?.dueForReplacement
              ? `${summary.dueForReplacement} due for replacement`
              : 'items owned'
          }
        />
        <StatTile
          label="Out now"
          value={summary?.outNow ?? '—'}
          note={summary?.overdue ? `${summary.overdue} past due` : 'all within date'}
          tone={summary?.overdue ? 'danger' : undefined}
        />
        <StatTile
          label="In repair"
          value={summary?.inRepair ?? '—'}
          note={summary?.inRepair ? 'away being fixed' : 'nothing at the shop'}
        />
        {access.canSeeFigures ? (
          <StatTile
            label="Book value"
            value={rupees(summary?.totalBookValue)}
            note={`${rupees(summary?.totalPurchaseValue)} bought`}
            dark
          />
        ) : (
          <div className="rounded-card border border-dashed border-border bg-surface p-5">
            <p className="eyebrow">Book value</p>
            <p className="mt-2 text-sm text-secondary">
              What the kit cost and what it is worth are hidden. What you can see is where every item
              is and who has it.
            </p>
          </div>
        )}
      </div>

      {/* Filters — the register's, not My kit's or the requests'. */}
      <div className={onRegister ? 'mb-4 flex flex-wrap items-center gap-2' : 'hidden'}>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Tag, name, make or serial"
          aria-label="Search the register"
          className="h-9 w-full max-w-xs rounded-input border border-border bg-white px-3 text-sm text-body outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25"
        />
        <div className="w-52">
          <Select
            value={category}
            onChange={setCategory}
            options={[{ value: '', label: 'Every category' }, ...CATEGORY_OPTIONS]}
            ariaLabel="Filter by category"
          />
        </div>
        {/* The stock check (assets self-service plan): held items nobody has ticked yet. */}
        {access.canManage && (check.open || notConfirmed) && (
          <label className="inline-flex h-9 items-center gap-2 rounded-card border border-border bg-white px-3 text-sm text-body">
            <input type="checkbox" checked={notConfirmed} onChange={(e) => setNotConfirmed(e.target.checked)} className="h-4 w-4 rounded border-border" />
            Not confirmed in this check
            <span className="text-secondary">({check.notConfirmed})</span>
          </label>
        )}
      </div>

      {/* Counts from the server, never from `assets` — opening In repair puts
          `status=IN_REPAIR` on the fetch, so counting the rows on screen made
          All report the repair count and Retired report zero. */}
      <Tabs<Tab>
        tabs={[
          ...(manages ? [] : [{ key: 'MINE' as const, label: 'My kit' }]),
          ...TABS.map((t) => ({
            ...t,
            count:
              t.key === 'ALL'
                ? counts.all
                : t.key === 'OUT'
                  ? counts.out
                  : t.key === 'REPAIR'
                    ? counts.repair
                    : counts.retired,
          })),
          { key: 'SMALL' as const, label: 'Small items' },
          ...(manages
            ? [
                { key: 'REQUESTS' as const, label: 'Requests', count: data?.openRequests ?? 0 },
                { key: 'MINE' as const, label: 'My kit' },
              ]
            : []),
        ]}
        active={tab}
        onChange={setTab}
      />

      {error && (
        <div className="mt-4 rounded-card border border-danger/30 bg-danger-tint px-3 py-2.5 text-sm text-danger">
          {error}
        </div>
      )}

      {tab === 'MINE' ? (
        <MyKit />
      ) : tab === 'SMALL' ? (
        <SmallItems />
      ) : tab === 'REQUESTS' ? (
        <AssetRequests />
      ) : tab === 'OUT' ? (
        <OutNowBoard movements={outNow} loading={loading} onOpen={(id) => router.push(`/assets/${id}`)} />
      ) : (
        <div className="overflow-hidden rounded-card border border-border">
          <div className="overflow-x-auto">
            <table className="w-full data-table">
              <thead>
                <tr className="border-b border-border">
                  {access.canManage && (
                    <th className="w-10">
                      <input
                        type="checkbox"
                        aria-label="Pick every row shown for stickers"
                        checked={rows.length > 0 && rows.every((a) => forStickers.has(a.id))}
                        onChange={(e) => setForStickers(e.target.checked ? new Set(rows.map((a) => a.id)) : new Set())}
                        className="h-4 w-4 rounded border-border"
                      />
                    </th>
                  )}
                  <Th>Tag</Th>
                  <Th>Item</Th>
                  <Th>Status</Th>
                  <Th>Held by</Th>
                  <Th>Due back</Th>
                  <Th>Condition</Th>
                  {access.canSeeFigures && <Th right>Book value</Th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {loading ? (
                  <tr>
                    <td colSpan={8} className="px-5 py-12 text-center text-sm text-secondary">
                      Loading…
                    </td>
                  </tr>
                ) : rows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="p-5">
                      <EmptyState
                        icon={Package}
                        title={tab === 'RETIRED' ? 'Nothing retired yet' : 'Nothing on the register yet'}
                        hint={
                          tab === 'RETIRED'
                            ? 'Kit that is written off, sold or lost stays here so the history survives it.'
                            : 'Enter a laptop or a lens and it gets a tag, a book value and a place to record who has it.'
                        }
                        action={
                          access.canManage && tab !== 'RETIRED' ? (
                            <Button size="sm" variant="primary" icon={Plus} onClick={() => setCreating(true)}>
                              Enter kit
                            </Button>
                          ) : undefined
                        }
                      />
                    </td>
                  </tr>
                ) : (
                  rows.map((a) => (
                    <tr
                      key={a.id}
                      className="cursor-pointer transition-colors hover:bg-subtle"
                      onClick={() => router.push(`/assets/${a.id}`)}
                    >
                      {access.canManage && (
                        <td onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Pick ${a.tag} for stickers`}
                            checked={forStickers.has(a.id)}
                            onChange={() => tickForStickers(a.id)}
                            className="h-4 w-4 rounded border-border"
                          />
                        </td>
                      )}
                      <td className="font-mono text-xs text-secondary">{a.tag}</td>
                      <td className="">
                        <p className="text-sm font-semibold text-primary">{a.name}</p>
                        <p className="text-micro text-secondary">
                          {assetCategoryLabel(a.category)}
                          {a.make ? ` · ${a.make}` : ''}
                        </p>
                      </td>
                      <td className="">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={assetTone(a.status)}>{assetStatusLabel(a.status)}</Badge>
                          {a.fullyDepreciated && !['RETIRED', 'SOLD', 'LOST'].includes(a.status) && (
                            <Badge tone="neutral">Due for replacement</Badge>
                          )}
                        </div>
                      </td>
                      <td className="text-secondary">
                        {a.currentHolder?.name ?? '—'}
                        {a.currentHolder && !a.currentHolder.active && (
                          <span className="ml-1.5 text-micro text-danger">(left)</span>
                        )}
                      </td>
                      <td className={`${a.overdue ? 'text-danger' : 'text-secondary'}`}>
                        {a.dueAt ? dueLabel(a.dueAt) : '—'}
                      </td>
                      <td className="text-secondary">{a.condition.toLowerCase()}</td>
                      {access.canSeeFigures && (
                        <td className="text-right tabular-nums text-primary">
                          {rupees(a.bookValue)}
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {importing && (
        <ImportAssetsModal
          onClose={() => setImporting(false)}
          onImported={() => {
            setImporting(false);
            void load();
          }}
        />
      )}

      {creating && (
        <NewAssetModal
          open={creating}
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            void load();
          }}
        />
      )}
    </div>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return (
    <th
      className={`eyebrow px-4 py-3 first:px-5 ${
        right ? 'text-right' : 'text-left'
      }`}
    >
      {children}
    </th>
  );
}

/**
 * Out now: one card per open booking, late ones first.
 *
 * A board rather than a table because these are things to ACT on, not rows to
 * compare — and because the one number that matters, how late it is, deserves
 * to be the loudest thing on the card.
 */
function OutNowBoard({
  movements,
  loading,
  onOpen,
}: {
  movements: AssetMovementRow[];
  loading: boolean;
  onOpen: (assetId: string) => void;
}) {
  const sorted = useMemo(
    () => [...movements].sort((a, b) => (b.daysOverdue ?? 0) - (a.daysOverdue ?? 0)),
    [movements],
  );

  if (loading) {
    return <p className="px-5 py-12 text-center text-sm text-secondary">Loading…</p>;
  }

  if (sorted.length === 0) {
    return (
      <div className="mt-4">
        <EmptyState
          icon={Package}
          title="Nothing is out"
          hint="Every bookable item is in the office. When gear goes out on a shoot it shows up here with the date it is due back."
        />
      </div>
    );
  }

  return (
    <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {sorted.map((m) => (
        <button
          key={m.id}
          onClick={() => onOpen(m.asset.id)}
          className={`rounded-button border p-4 text-left transition-colors hover:bg-subtle ${
            m.overdue ? 'border-danger/30 bg-danger-tint/50' : 'border-border bg-white'
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-primary">{m.asset.name}</p>
              <p className="font-mono text-micro text-secondary">{m.asset.tag}</p>
            </div>
            {m.overdue && (
              <span className="eyebrow flex shrink-0 items-center gap-1 text-danger">
                <AlertTriangle className="h-3.5 w-3.5" strokeWidth={2} />
                {m.daysOverdue}d late
              </span>
            )}
          </div>
          <dl className="mt-3 space-y-1">
            <Line label="With">{m.user.name}</Line>
            <Line label="For">{m.purpose || m.project?.name || 'not recorded'}</Line>
            <Line label="Back">{shortDate(m.dueAt)}</Line>
          </dl>
        </button>
      ))}
    </div>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <dt className="eyebrow w-10 shrink-0">{label}</dt>
      <dd className="min-w-0 truncate text-xs text-body">{children}</dd>
    </div>
  );
}
