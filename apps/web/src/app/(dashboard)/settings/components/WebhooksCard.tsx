'use client';

/**
 * Settings → API → Webhooks (API Plan 3, Part D). Management only.
 *
 * Flowzen tells another app when something happens: a deal won, a task done,
 * a payment in. Each webhook is an https:// address, the events it is sent,
 * and a format: JSON for Zapier, Make or n8n, or a Slack message (Google Chat
 * takes it too). Its signing secret is shown once, when it is made.
 */

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Check, Copy, History, Pause, Pencil, Play, Plus, Send, Trash2, Webhook as WebhookIcon } from 'lucide-react';
import { api, ApiError, type WebhookEventInfo, type WebhookRow } from '@/lib/api-v2';
import { SectionCard } from '@/components/ui/section-card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Field, FieldSelect } from '@/components/ui/field';
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal';
import { EmptyState, ErrorNote, Note } from '@/components/ui/empty-state';
import { RowMenu } from '@/components/ui/row-menu';
import { Table, THead, TH, TBody, TR, TD } from '@/components/ui/table';
import { useConfirmStore } from '@/stores/confirm';
import { cn } from '@/lib/utils';

const KEY = ['webhooks'] as const;

const FORMAT_OPTIONS = [
  { value: 'JSON', label: 'JSON: for Zapier, Make or n8n' },
  { value: 'SLACK', label: 'Slack message: one line (works for Google Chat too)' },
];

export function WebhooksCard({ when }: { when: (iso: string) => string }) {
  const { data, error } = useQuery({ queryKey: KEY, queryFn: () => api.webhooks.list() });
  const [editing, setEditing] = useState<WebhookRow | 'new' | null>(null);
  const [secret, setSecret] = useState<{ name: string; secret: string } | null>(null);
  const [log, setLog] = useState<WebhookRow | null>(null);

  if (error) return <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load the webhooks.'}</ErrorNote>;
  if (!data) return null;

  return (
    <SectionCard
      title="Webhooks"
      description="Tell another app when something happens in Flowzen: a deal won, a task done, a payment in. Management only."
      aside={
        <Button variant="primary" size="sm" icon={Plus} onClick={() => setEditing('new')} disabled={data.webhooks.length >= data.max}>
          New webhook
        </Button>
      }
    >
      {!data.apiEnabled && (
        <div className="mb-4">
          <Note tone="warn">API keys are switched off, so webhooks are not sent either.</Note>
        </div>
      )}
      {data.webhooks.length === 0 ? (
        <EmptyState
          size="sm"
          title="No webhooks yet."
          hint="Paste a Zapier, Make or n8n catch address for JSON, or a Slack incoming-webhook address for one line per event."
        />
      ) : (
        <ul className="-mx-5 divide-y divide-line sm:-mx-6" data-testid="webhooks">
          {data.webhooks.map((w) => (
            <WebhookItem key={w.id} row={w} events={data.events} when={when} onEdit={() => setEditing(w)} onLog={() => setLog(w)} />
          ))}
        </ul>
      )}

      {editing && (
        <WebhookModal
          row={editing === 'new' ? null : editing}
          events={data.events}
          onClose={() => setEditing(null)}
          onCreated={(name, s) => {
            setEditing(null);
            setSecret({ name, secret: s });
          }}
        />
      )}
      {secret && <SecretModal shown={secret} onClose={() => setSecret(null)} />}
      {log && <DeliveriesModal row={log} when={when} onClose={() => setLog(null)} />}
    </SectionCard>
  );
}

function WebhookItem({
  row,
  events,
  when,
  onEdit,
  onLog,
}: {
  row: WebhookRow;
  events: WebhookEventInfo[];
  when: (iso: string) => string;
  onEdit: () => void;
  onLog: () => void;
}) {
  const qc = useQueryClient();
  const confirm = useConfirmStore((s) => s.confirm);
  const [testing, setTesting] = useState(false);
  const reload = () => void qc.invalidateQueries({ queryKey: KEY });
  const labelOf = (k: string) => events.find((e) => e.key === k)?.label ?? k;

  const test = async () => {
    setTesting(true);
    try {
      const out = await api.webhooks.test(row.id);
      if (out.ok) toast.success(`Sent. It answered ${out.statusCode}.`);
      else toast.error(out.error ?? 'It did not answer.');
      reload();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not send the test');
    } finally {
      setTesting(false);
    }
  };
  const setActive = async (active: boolean) => {
    try {
      await api.webhooks.update(row.id, { active });
      toast.success(active ? `"${row.name}" resumed` : `"${row.name}" paused`);
      reload();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not change it');
    }
  };
  const remove = async () => {
    const ok = await confirm({
      title: `Delete "${row.name}"?`,
      message: 'It stops at once, and its delivery log goes with it.',
      confirmText: 'Delete it',
      variant: 'danger',
    });
    if (!ok) return;
    try {
      await api.webhooks.remove(row.id);
      toast.success(`"${row.name}" deleted`);
      reload();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not delete it');
    }
  };

  return (
    <li className={cn('px-5 py-4 sm:px-6', !row.active && 'opacity-80')}>
      <div className="flex items-start gap-3">
        <WebhookIcon className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-primary">{row.name}</span>
            <Badge tone={row.active ? 'good' : 'warn'}>{row.active ? 'Sending' : 'Paused'}</Badge>
            <Badge tone="neutral">{row.format === 'SLACK' ? 'Slack message' : 'JSON'}</Badge>
          </div>
          <p className="break-all font-mono text-micro text-secondary">{row.url}</p>
          <p className="text-xs text-body">{row.events.map(labelOf).join(' · ')}</p>
          <p className="text-xs text-secondary">
            {row.last ? `Last ${row.last.status === 'SENT' ? 'sent' : 'failed'} ${when(row.last.at)}` : 'Nothing sent yet'}
            {` · ${row.sent ?? 0} sent, ${row.failed ?? 0} failed in 30 days`}
            {!row.active && row.pausedAt ? ` · Paused ${when(row.pausedAt)}` : ''}
            {` · Made by ${row.createdBy.name}`}
          </p>
        </div>
        <Button size="sm" icon={Send} loading={testing} onClick={() => void test()}>
          Send test
        </Button>
        <RowMenu
          label={`Actions for ${row.name}`}
          actions={[
            { label: 'Delivery log', icon: History, onSelect: onLog },
            { label: 'Edit', icon: Pencil, onSelect: onEdit },
            { label: 'Pause', icon: Pause, onSelect: () => void setActive(false), visible: row.active },
            { label: 'Resume', icon: Play, onSelect: () => void setActive(true), visible: !row.active },
            { label: 'Delete', icon: Trash2, onSelect: () => void remove(), tone: 'danger' },
          ]}
        />
      </div>
    </li>
  );
}

function WebhookModal({
  row,
  events,
  onClose,
  onCreated,
}: {
  row: WebhookRow | null;
  events: WebhookEventInfo[];
  onClose: () => void;
  onCreated: (name: string, secret: string) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(row?.name ?? '');
  const [url, setUrl] = useState(row?.url ?? '');
  const [format, setFormat] = useState<'JSON' | 'SLACK'>(row?.format ?? 'JSON');
  const [ticked, setTicked] = useState<string[]>(row?.events ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groups = [...new Set(events.map((e) => e.group))];
  const toggle = (k: string) => setTicked((t) => (t.includes(k) ? t.filter((x) => x !== k) : [...t, k]));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      if (row) {
        await api.webhooks.update(row.id, { name: name.trim(), url: url.trim(), format, events: ticked });
        toast.success('Saved');
        onClose();
      } else {
        const out = await api.webhooks.create({ name: name.trim(), url: url.trim(), format, events: ticked });
        onCreated(out.webhook.name, out.secret);
      }
      void qc.invalidateQueries({ queryKey: KEY });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save it');
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={row ? `Edit · ${row.name}` : 'New webhook'} size="lg">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <ModalBody className="space-y-4">
          {error && <ErrorNote onDismiss={() => setError(null)}>{error}</ErrorNote>}
          <Field label="Name" value={name} onChange={setName} required placeholder="Sales channel in Slack" />
          <Field
            label="Address"
            value={url}
            onChange={setUrl}
            required
            placeholder="https://hooks.slack.com/services/…"
            hint="https:// only. An address on a private network is refused."
          />
          <FieldSelect label="Format" value={format} onChange={(v) => setFormat(v as 'JSON' | 'SLACK')} options={FORMAT_OPTIONS} />
          <div>
            <p className="eyebrow mb-2">Events</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {groups.map((g) => (
                <fieldset key={g}>
                  <legend className="mb-1.5 text-xs font-semibold text-primary">{g}</legend>
                  <div className="space-y-1">
                    {events
                      .filter((e) => e.group === g)
                      .map((e) => (
                        <label key={e.key} className="flex items-center gap-2 text-sm text-body">
                          <input type="checkbox" checked={ticked.includes(e.key)} onChange={() => toggle(e.key)} className="h-4 w-4 rounded border-border" />
                          {e.label}
                        </label>
                      ))}
                  </div>
                </fieldset>
              ))}
            </div>
          </div>
          <Note>
            What is sent: names, ids, owners, status and the Flowzen link; the amount on money events and the value of a won deal. Never
            salaries, cost rates, logins, subscriptions, or notes people typed.
          </Note>
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!name.trim() || !url.trim() || ticked.length === 0}>
            {row ? 'Save' : 'Add webhook'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}

function SecretModal({ shown, onClose }: { shown: { name: string; secret: string }; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shown.secret);
      setCopied(true);
    } catch {
      toast.error('Could not copy. Select it and copy it by hand.');
    }
  };
  return (
    <Modal open onClose={onClose} title={`"${shown.name}" is ready`}>
      <ModalBody className="space-y-4">
        <Note tone="warn">This is the only time the signing secret is shown. Copy it now if the other app checks signatures.</Note>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-xs text-primary">{shown.secret}</code>
          <Button size="sm" icon={copied ? Check : Copy} onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
        <p className="text-sm text-secondary">
          Every request carries <code className="font-mono text-xs">X-Flowzen-Signature: sha256=…</code>, the HMAC-SHA256 of the body with this
          secret, plus <code className="font-mono text-xs">X-Flowzen-Event</code> and <code className="font-mono text-xs">X-Flowzen-Delivery</code>. The
          body&apos;s <code className="font-mono text-xs">id</code> is unique and signed with it: ignore one you have already seen, and a copied
          request cannot be played to you twice.
        </p>
      </ModalBody>
      <ModalFooter>
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </ModalFooter>
    </Modal>
  );
}

const DELIVERY_STATUS = {
  SENT: { label: 'Sent', tone: 'good' },
  PENDING: { label: 'Trying again', tone: 'warn' },
  FAILED: { label: 'Failed', tone: 'bad' },
} as const;

function DeliveriesModal({ row, when, onClose }: { row: WebhookRow; when: (iso: string) => string; onClose: () => void }) {
  const { data, error } = useQuery({ queryKey: [...KEY, row.id, 'deliveries'], queryFn: () => api.webhooks.deliveries(row.id) });
  return (
    <Modal open onClose={onClose} title={`Delivery log · ${row.name}`} size="lg">
      <ModalBody>
        {error && <ErrorNote>{error instanceof ApiError ? error.message : 'Could not load the log.'}</ErrorNote>}
        {!data ? (
          <p className="text-sm text-secondary">Loading…</p>
        ) : data.deliveries.length === 0 ? (
          <EmptyState size="sm" title="Nothing in the last 30 days." />
        ) : (
          <Table>
            <THead>
              <TR>
                <TH>When</TH>
                <TH>Event</TH>
                <TH>Result</TH>
                <TH>Tries</TH>
              </TR>
            </THead>
            <TBody>
              {data.deliveries.map((d) => (
                <TR key={d.id}>
                  <TD className="text-xs text-secondary">{when(d.createdAt)}</TD>
                  <TD className="font-mono text-micro">{d.event}</TD>
                  <TD>
                    <span className="inline-flex items-center gap-1.5">
                      <Badge tone={DELIVERY_STATUS[d.status].tone}>{DELIVERY_STATUS[d.status].label}</Badge>
                      <span className="text-xs text-secondary">
                        {d.lastStatusCode ?? ''}
                        {d.status !== 'SENT' && d.lastError ? ` ${d.lastError}` : ''}
                      </span>
                    </span>
                  </TD>
                  <TD className="tabular-nums">{d.tries}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      </ModalFooter>
    </Modal>
  );
}
