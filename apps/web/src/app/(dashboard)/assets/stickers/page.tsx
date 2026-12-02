'use client';

/**
 * Stickers on A4 sheets (small items and scan plan, decision 6).
 *
 * `?assets=id,id&small=id` — the register and the small items list send the
 * ticked ones here. Each sticker carries a QR code of the item's own link,
 * its tag (or the type's name), the item's name and the studio name small.
 * The QR holds only the link: never a name or a price.
 *
 * Printed with the browser's own Print → Save as PDF, no PDF library. The
 * sheet is laid out in millimetres for two common sheets:
 *   · 24 per sheet — 63.5 × 33.9 mm, 3 × 8 (the "L7159" size)
 *   · 65 per sheet — 38.1 × 21.2 mm, 5 × 13 (the "L7651" size)
 * "Start at sticker n" uses up a half-used sheet.
 *
 * The links come from `window.location.origin`, so stickers printed from a
 * local copy point at the local copy — the page says so.
 */

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { ArrowLeft, Printer } from 'lucide-react';
import { api } from '@/lib/api-v2';
import { usePageHeader } from '@/hooks/usePageHeader';
import { Button } from '@/components/ui/button';
import { ErrorNote, Note } from '@/components/ui/empty-state';
import { Select } from '@/components/ui/select';
import { useAuthStore } from '@/stores';

type Layout = {
  perSheet: number;
  cols: number;
  /** Sticker size and the sheet's margins and pitch, in mm. */
  w: number;
  h: number;
  left: number;
  top: number;
  pitchX: number;
  pitchY: number;
};

const LAYOUTS: Record<'24' | '65', Layout> = {
  '24': { perSheet: 24, cols: 3, w: 63.5, h: 33.9, left: 7.2, top: 12.9, pitchX: 66.04, pitchY: 33.9 },
  '65': { perSheet: 65, cols: 5, w: 38.1, h: 21.2, left: 4.7, top: 10.7, pitchX: 40.6, pitchY: 21.2 },
};

type Sticker = { key: string; url: string; code: string; name: string };

const ids = (raw: string | null) => (raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : []);

export default function StickersPage() {
  const search = useSearchParams();
  const assetIds = useMemo(() => ids(search.get('assets')), [search]);
  const smallIds = useMemo(() => ids(search.get('small')), [search]);
  const studio = useAuthStore((s) => s.user?.organization?.name) ?? '';
  const [layoutKey, setLayoutKey] = useState<'24' | '65'>('24');
  const [startAt, setStartAt] = useState('1');
  const [qr, setQr] = useState<Record<string, string>>({});
  const [origin, setOrigin] = useState('');

  usePageHeader('Print stickers', 'A4 sticker sheets');

  useEffect(() => setOrigin(window.location.origin), []);

  const { data, isPending, error } = useQuery({
    queryKey: ['assets', 'stickers', assetIds.join(','), smallIds.join(',')],
    queryFn: async () => {
      const [register, small] = await Promise.all([
        assetIds.length ? api.assets.listFull({ limit: '500' }) : Promise.resolve(null),
        smallIds.length ? api.assets.small.list() : Promise.resolve(null),
      ]);
      return {
        assets: (register?.data ?? []).filter((a) => assetIds.includes(a.id)),
        small: (small?.data ?? []).filter((s) => smallIds.includes(s.id)),
      };
    },
  });

  // In the order they were ticked.
  const stickers: Sticker[] = useMemo(() => {
    if (!data || !origin) return [];
    const byId = new Map(data.assets.map((a) => [a.id, a]));
    const smallById = new Map(data.small.map((s) => [s.id, s]));
    return [
      ...assetIds.flatMap((id) => {
        const a = byId.get(id);
        return a ? [{ key: `a-${a.id}`, url: `${origin}/assets/${a.id}`, code: a.tag, name: a.name }] : [];
      }),
      ...smallIds.flatMap((id) => {
        const s = smallById.get(id);
        return s ? [{ key: `s-${s.id}`, url: `${origin}/assets/small/${s.id}`, code: s.name, name: s.location ?? 'Small item' }] : [];
      }),
    ];
  }, [data, origin, assetIds, smallIds]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      stickers.map(async (s) => [s.key, await QRCode.toString(s.url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' })] as const),
    ).then((pairs) => {
      if (!cancelled) setQr(Object.fromEntries(pairs));
    });
    return () => {
      cancelled = true;
    };
  }, [stickers]);

  const layout = LAYOUTS[layoutKey];
  const start = Math.min(Math.max(1, Math.floor(Number(startAt)) || 1), layout.perSheet);
  // Empty places first, then the stickers, cut into sheets.
  const places: (Sticker | null)[] = [...Array<null>(start - 1).fill(null), ...stickers];
  const sheets: (Sticker | null)[][] = [];
  for (let i = 0; i < places.length; i += layout.perSheet) sheets.push(places.slice(i, i + layout.perSheet));
  const missing = assetIds.length + smallIds.length - stickers.length;

  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, '');
  const notProduction =
    Boolean(origin) && (/^https?:\/\/(localhost|127\.|10\.|192\.168\.)/.test(origin) || (Boolean(appUrl) && origin !== appUrl));

  const small = layoutKey === '65';

  return (
    <div className="page-shell">
      <style>{`
        @media print {
          @page { size: A4; margin: 0; }
          html, body { background: #fff !important; }
          body * { visibility: hidden !important; }
          .sticker-print, .sticker-print * { visibility: visible !important; }
          .sticker-print { position: absolute; left: 0; top: 0; }
          .sticker-sheet { box-shadow: none !important; margin: 0 !important; border: 0 !important; }
        }
        .sticker-qr svg { width: 100%; height: 100%; display: block; }
      `}</style>

      <div className="print:hidden">
        <Link href="/assets" className="mb-4 inline-flex items-center gap-1.5 text-xs font-medium text-secondary hover:text-primary">
          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} /> Assets
        </Link>

        <div className="mb-4 flex flex-wrap items-end gap-3">
          <div className="w-60">
            <p className="eyebrow mb-1.5">Sheet</p>
            <Select
              value={layoutKey}
              onChange={(v) => setLayoutKey(v as '24' | '65')}
              options={[
                { value: '24', label: '24 per sheet (64 × 34 mm)' },
                { value: '65', label: '65 per sheet (38 × 21 mm)' },
              ]}
              ariaLabel="Sticker sheet"
            />
          </div>
          <label className="block">
            <span className="eyebrow mb-1.5 block">Start at sticker</span>
            <input
              type="number"
              min={1}
              max={layout.perSheet}
              value={startAt}
              onChange={(e) => setStartAt(e.target.value)}
              className="h-9 w-24 rounded-input border border-border bg-white px-3 text-sm text-body"
              aria-label="Start at sticker number"
            />
          </label>
          <Button variant="primary" icon={Printer} onClick={() => window.print()} disabled={stickers.length === 0}>
            Print
          </Button>
        </div>

        <div className="mb-4 space-y-2">
          <Note>
            {stickers.length} {stickers.length === 1 ? 'sticker' : 'stickers'} on {sheets.length || 0} {sheets.length === 1 ? 'sheet' : 'sheets'}. In the print
            window choose A4, margins “None” and scale 100%, then print on the sticker sheet (or Save as PDF).
          </Note>
          {notProduction && (
            <Note tone="warn">
              This is not the live Flowzen address ({origin}). Stickers printed from here open this copy, not the live one. Print the real
              ones from the live site.
            </Note>
          )}
          {missing > 0 && <Note tone="warn">{missing} picked {missing === 1 ? 'item was' : 'items were'} not found and left out.</Note>}
          {error && <ErrorNote>Could not load the items to print.</ErrorNote>}
          {isPending && <p className="text-sm text-secondary">Loading…</p>}
        </div>
      </div>

      <div className="sticker-print overflow-x-auto">
        {sheets.map((sheet, si) => (
          <div
            key={si}
            className="sticker-sheet relative mb-6 bg-white ring-1 ring-border print:mb-0 print:ring-0"
            style={{ width: '210mm', height: '297mm', breakAfter: si < sheets.length - 1 ? 'page' : 'auto' }}
          >
            {sheet.map((s, i) => {
              if (!s) return null;
              const col = i % layout.cols;
              const row = Math.floor(i / layout.cols);
              const pad = small ? 1.5 : 2.5;
              const qrSize = layout.h - pad * 2;
              return (
                <div
                  key={s.key}
                  className="absolute flex items-center overflow-hidden text-black"
                  style={{
                    left: `${layout.left + col * layout.pitchX}mm`,
                    top: `${layout.top + row * layout.pitchY}mm`,
                    width: `${layout.w}mm`,
                    height: `${layout.h}mm`,
                    padding: `${pad}mm`,
                    gap: `${pad}mm`,
                  }}
                >
                  <div
                    className="sticker-qr shrink-0"
                    style={{ width: `${qrSize}mm`, height: `${qrSize}mm` }}
                    // The library's own SVG of our own link; nothing from the item goes in it.
                    dangerouslySetInnerHTML={{ __html: qr[s.key] ?? '' }}
                  />
                  <div className="min-w-0 flex-1 leading-tight">
                    <p className="truncate font-mono font-bold" style={{ fontSize: small ? '6.5pt' : '9pt' }}>
                      {s.code}
                    </p>
                    <p className="overflow-hidden" style={{ fontSize: small ? '5.5pt' : '7.5pt', maxHeight: small ? '2.2em' : '3.4em' }}>
                      {s.name}
                    </p>
                    {studio && (
                      <p className="mt-0.5 truncate text-secondary" style={{ fontSize: small ? '4.5pt' : '5.5pt' }}>
                        {studio}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
