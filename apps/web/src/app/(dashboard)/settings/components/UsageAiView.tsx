'use client';

/**
 * Settings → Usage → AI: what the AI was used for this month, by whom, and
 * about what it cost.
 *
 * Every request to the model adds to a running total per person, feature and
 * model. The cost is an estimate from the prices typed in on Settings → Zen
 * assistant, and counts cached input at the full price, so the real bill is
 * the same or a little lower. Without prices it shows the tokens alone.
 */

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type AiFeature, type AiUsageTotals } from '@/lib/api-v2';
import { ErrorNote } from '@/components/ui/empty-state';
import { SectionCard } from '@/components/ui/section-card';
import { Select } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Table, THead, TH, TBody, TR, TD } from '@/components/ui/table';

const FEATURE_LABEL: Record<AiFeature, string> = {
  ZEN: 'Zen',
  PROPOSAL_WRITER: 'Write with AI (proposals)',
  BRIEF_SUMMARY: 'Monday brief summary',
};

/** 1234567 → "1.2M", 45200 → "45.2k". */
export const compactTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);

/** Dollars, with cents; under a cent says so rather than "$0.00". */
export const dollars = (n: number): string => (n > 0 && n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`);

/** "2026-12" → "December 2026". */
export const monthLabel = (m: string) =>
  new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${m}-01T00:00:00Z`));

const tokensIn = (t: AiUsageTotals) => t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;

export function UsageAiView({ onOpenZenSettings }: { onOpenZenSettings: () => void }) {
  const [month, setMonth] = useState<string | undefined>(undefined);
  const { data, isPending, error } = useQuery({
    queryKey: ['usage-ai', month ?? 'current'],
    queryFn: () => api.usage.ai(month),
  });

  return (
    <SectionCard
      title="AI"
      description="Every request to the AI, counted by person and by month: Zen, Write with AI on proposals, and the Monday brief summary."
      aside={
        data && data.months.length > 1 ? (
          <Select
            ariaLabel="Month"
            value={data.month}
            onChange={setMonth}
            options={data.months.map((m) => ({ value: m, label: monthLabel(m) }))}
          />
        ) : undefined
      }
      bodyClassName="space-y-5"
    >
      {error ? (
        <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load the AI usage'}</ErrorNote>
      ) : isPending || !data ? (
        <div className="space-y-3" aria-busy="true">
          <div className="h-8 w-2/3 animate-pulse rounded-lg bg-subtle" />
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-10 animate-pulse rounded-lg bg-subtle" />
          ))}
        </div>
      ) : (
        <div className="space-y-5">
          <div>
            <p className="text-lg font-semibold text-primary tabular-nums">
              {data.total.requests === 0
                ? `No AI use in ${monthLabel(data.month)}`
                : data.priced
                  ? `About ${dollars(data.total.cost ?? 0)} in ${monthLabel(data.month)}`
                  : `${compactTokens(tokensIn(data.total) + data.total.outputTokens)} tokens in ${monthLabel(data.month)}`}
            </p>
            <p className="mt-0.5 text-xs text-secondary tabular-nums">
              {data.total.questions} question{data.total.questions === 1 ? '' : 's'} · {data.total.requests} request
              {data.total.requests === 1 ? '' : 's'} · {compactTokens(tokensIn(data.total))} in, {compactTokens(data.total.outputTokens)} out
              {data.models.length ? ` · ${data.models.join(', ')}` : ''}
              {data.limit !== null ? ` · limit ${data.limit} Zen questions a person` : ''}
            </p>
          </div>

          {data.people.length > 0 && (
            <Table>
              <THead>
                <tr>
                  <TH>Person</TH>
                  <TH numeric>Zen questions</TH>
                  <TH numeric>Requests</TH>
                  <TH numeric>Tokens in</TH>
                  <TH numeric>Tokens out</TH>
                  {data.priced && <TH numeric>Estimated cost</TH>}
                </tr>
              </THead>
              <TBody>
                {data.people.map((p) => (
                  <TR key={p.userId ?? 'automatic'}>
                    <TD className="font-medium text-primary">
                      {p.name}
                      {p.zenLimit !== null && p.zenQuestions >= p.zenLimit && (
                        <Badge tone="warn" className="ml-2">
                          At the limit
                        </Badge>
                      )}
                    </TD>
                    <TD numeric>{p.userId === null ? '—' : p.zenLimit !== null ? `${p.zenQuestions} of ${p.zenLimit}` : p.zenQuestions}</TD>
                    <TD numeric>{p.requests}</TD>
                    <TD numeric>{compactTokens(tokensIn(p))}</TD>
                    <TD numeric>{compactTokens(p.outputTokens)}</TD>
                    {data.priced && <TD numeric>{dollars(p.cost ?? 0)}</TD>}
                  </TR>
                ))}
              </TBody>
            </Table>
          )}

          {data.features.length > 1 && (
            <Table>
              <THead>
                <tr>
                  <TH>Used for</TH>
                  <TH numeric>Requests</TH>
                  <TH numeric>Tokens</TH>
                  {data.priced && <TH numeric>Estimated cost</TH>}
                </tr>
              </THead>
              <TBody>
                {data.features.map((f) => (
                  <TR key={f.feature}>
                    <TD className="text-primary">{FEATURE_LABEL[f.feature] ?? f.feature}</TD>
                    <TD numeric>{f.requests}</TD>
                    <TD numeric>{compactTokens(tokensIn(f) + f.outputTokens)}</TD>
                    {data.priced && <TD numeric>{dollars(f.cost ?? 0)}</TD>}
                  </TR>
                ))}
              </TBody>
            </Table>
          )}

          <p className="text-xs text-secondary">
            {data.priced ? (
              <>
                Estimated at ${data.prices!.inputPerMillion} in and ${data.prices!.outputPerMillion} out per million
                tokens. Cached input is counted at the full price, so your provider&apos;s bill is the same or a
                little lower.{' '}
              </>
            ) : (
              <>No prices are set, so there is no cost estimate. </>
            )}
            <button type="button" onClick={onOpenZenSettings} className="font-medium text-accent underline-offset-2 hover:underline">
              {data.priced ? 'Change the prices or the limit' : 'Add your provider’s prices, or set a limit'}
            </button>
            .
          </p>
        </div>
      )}
    </SectionCard>
  );
}
