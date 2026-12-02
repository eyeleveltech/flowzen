'use client';

/**
 * Setup → Notifications (Notifications Plan 1, Part A) — Management only, like
 * its route.
 *
 * Whether phone notifications work, without opening the server: the keys
 * (right, or which one is wrong), who has a phone signed up, and what the last
 * seven days of pushes came to, with the commonest errors. A test goes to the
 * person looking, through the same route as Profile's "Send a test".
 */

import { useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { CheckCircle2, AlertTriangle } from 'lucide-react';
import { api, ApiError } from '@/lib/api-v2';
import { SectionCard } from '@/components/ui/section-card';
import { ErrorNote, Note } from '@/components/ui/empty-state';
import { Button } from '@/components/ui/button';

export function NotificationsTab() {
  const { data, isPending, error, refetch } = useQuery({ queryKey: ['push-health'], queryFn: () => api.push.health() });
  const [testing, setTesting] = useState(false);
  const h = data?.health;

  const sendTest = async () => {
    setTesting(true);
    try {
      const { devices } = await api.push.test();
      toast.success(devices === 1 ? 'Test sent to your phone. It should arrive in a few seconds.' : `Test sent to your ${devices} devices.`);
      setTimeout(() => void refetch(), 4000);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not send a test');
    } finally {
      setTesting(false);
    }
  };

  if (error) return <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load notification health'}</ErrorNote>;
  if (isPending || !h) return <div className="h-64 animate-pulse rounded-card bg-subtle" aria-busy="true" />;

  const d = h.lastDays;
  return (
    <div className="space-y-5">
      <SectionCard title="Keys" description="The three VAPID values on the server. Flowzen checks them at start-up and never shows them.">
        <div data-health="keys">
          {h.keys.ok ? (
            <p className="flex items-center gap-2 text-sm font-medium text-primary">
              <CheckCircle2 className="h-4 w-4 text-success" aria-hidden="true" /> The keys are right.
            </p>
          ) : (
            <Note tone="warn">
              <span className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {h.keys.problem}{' '}
                  {h.keys.missing
                    ? 'Phone notifications stay off until they are set (DEPLOY.md, "Phone notifications").'
                    : 'Fix it in /var/www/flowzen/.env on the server, then restart the api container. Phone notifications are off until then.'}
                </span>
              </span>
            </Note>
          )}
          {h.keys.ok && !h.switchedOn && (
            <p className="mt-2 text-sm text-secondary">
              Switched off for the studio.{' '}
              <Link href="/settings?tab=integrations" className="font-medium text-primary hover:underline">
                Integrations
              </Link>{' '}
              turns it on.
            </p>
          )}
        </div>
      </SectionCard>

      <SectionCard
        title="Phones"
        description="Devices signed up for phone notifications, and how many of the team have at least one."
        aside={
          <Button size="sm" variant="secondary" loading={testing} disabled={!h.keys.ok || !h.switchedOn} onClick={() => void sendTest()}>
            Send a test to me
          </Button>
        }
      >
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3" data-health="phones">
          <Figure label="Devices signed up" value={h.phones.devices} />
          <Figure label="People with a phone on" value={`${h.phones.peopleWithDevice} of ${h.phones.activePeople}`} />
        </dl>
      </SectionCard>

      <SectionCard title={`Last ${d.days} days`} description="Every push Flowzen queued, and what became of it.">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-5" data-health="days">
          <Figure label="Queued" value={d.queued} />
          <Figure label="Sent" value={d.sent} />
          <Figure label="Failed" value={d.failed} tone={d.failed > 0 ? 'bad' : undefined} />
          <Figure label="Waiting" value={d.waiting} hint="Held for working hours, or being tried again." />
          <Figure label="Not sent" value={d.notSent} hint="No phone, folded into a summary, or switched off." />
        </dl>
        {d.topErrors.length > 0 && (
          <div>
            <p className="eyebrow mb-1.5">Commonest errors</p>
            <ul className="divide-y divide-border rounded-card border border-border" data-health="errors">
              {d.topErrors.map((e) => (
                <li key={e.message} className="flex items-start justify-between gap-3 px-3 py-2 text-sm">
                  <span className="min-w-0 break-words font-mono text-xs text-body">{e.message || 'No message'}</span>
                  <span className="shrink-0 text-xs tabular-nums text-secondary">× {e.count}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </SectionCard>
    </div>
  );
}

function Figure({ label, value, hint, tone }: { label: string; value: number | string; hint?: string; tone?: 'bad' }) {
  return (
    <div>
      <dt className="eyebrow">{label}</dt>
      <dd className={`mt-1 text-xl font-semibold tabular-nums ${tone === 'bad' ? 'text-danger' : 'text-primary'}`}>{value}</dd>
      {hint && <p className="mt-0.5 text-micro text-secondary">{hint}</p>}
    </div>
  );
}
