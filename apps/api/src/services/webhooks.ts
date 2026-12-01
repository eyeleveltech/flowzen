import { createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { AlertSeverity, Prisma, type Webhook, type WebhookFormat } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { emitToUser } from '../liveStream.js';
import { forgetAlertClauses } from './alertClauseCache.js';
import { WEBHOOK_PAUSED_RULE } from './alertRules.js';
import { decryptSecret } from '../utils/crypto.js';
import { rawLinkFor, taskLink } from '../utils/recordLink.js';
import { logger } from '../utils/logger.js';

/**
 * Webhooks (API Plan 3, Part D): Flowzen telling another app when something
 * happens.
 *
 * ─── One source ─────────────────────────────────────────────────────────────
 * No route calls a webhook. The worker reads NEW Activity rows (and newly
 * raised Alerts, for the Clients events) behind a cursor per organisation, and
 * maps each to an event. So a deal won on the pipeline board and a deal won
 * through the API are the same Activity row, and send the same webhook.
 *
 * ─── What is sent ──────────────────────────────────────────────────────────
 * Ids, names, owner, status, the Flowzen link; the amount on money events and
 * the value on `deal.won` (only Management sets webhooks up). Never salaries,
 * cost rates, Logins, Subscriptions, or notes and other free text people typed
 * beyond a title or a name.
 *
 * ─── Safe to send ───────────────────────────────────────────────────────────
 * HTTPS only, and never to a private, loopback, link-local or metadata address:
 * checked when the URL is saved, and again at connect time through the socket's
 * own DNS lookup, so a name that resolves somewhere else later is still refused.
 * Every request is signed: X-Flowzen-Signature is sha256= HMAC of the body.
 */

// ── The events ───────────────────────────────────────────────────────────────

export const WEBHOOK_EVENTS = [
  { key: 'lead.created', group: 'Sales', label: 'A lead is added' },
  { key: 'lead.promoted', group: 'Sales', label: 'A lead becomes a company' },
  { key: 'deal.created', group: 'Sales', label: 'A deal is put on the pipeline' },
  { key: 'deal.won', group: 'Sales', label: 'A deal is won' },
  { key: 'deal.lost', group: 'Sales', label: 'A deal is lost' },
  { key: 'task.created', group: 'Work', label: 'A task is created' },
  { key: 'task.done', group: 'Work', label: 'A task is done' },
  { key: 'project.created', group: 'Work', label: 'A project starts' },
  { key: 'project.delivered', group: 'Work', label: 'A project is delivered' },
  { key: 'retainer.created', group: 'Work', label: 'A retainer starts' },
  { key: 'retainer.stopped', group: 'Work', label: 'A retainer stops' },
  { key: 'retainer.resumed', group: 'Work', label: 'A retainer resumes' },
  { key: 'client.health_red', group: 'Clients', label: 'A client’s health turns Red' },
  { key: 'retainer.renewing', group: 'Clients', label: 'A retainer is coming up for renewal' },
  { key: 'client.quiet', group: 'Clients', label: 'A client has gone quiet' },
  { key: 'invoice.raised', group: 'Money', label: 'An invoice is raised' },
  { key: 'payment.received', group: 'Money', label: 'A payment is received' },
  { key: 'proforma.generated', group: 'Money', label: 'A proforma is generated' },
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]['key'];
export const EVENT_KEYS = WEBHOOK_EVENTS.map((e) => e.key) as [WebhookEvent, ...WebhookEvent[]];

export const MAX_WEBHOOKS = 20;
/** The first send, then a retry after each of these: about 15 hours in all. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 12 * 3_600_000];
export const MAX_TRIES = RETRY_DELAYS_MS.length + 1;
/** Failed sends in a row, across its deliveries, before a webhook pauses itself. */
export const PAUSE_AFTER = 20;
export const TIMEOUT_MS = 10_000;
export const DELIVERY_KEEP_DAYS = 30;
/** Rows newer than this are left for the next run, so a transaction still committing is never skipped. */
const SETTLE_MS = 5_000;

/** The Alert rules the Clients events come from. */
const ALERT_EVENTS: Record<string, WebhookEvent> = {
  CLIENT_HEALTH_RED: 'client.health_red',
  RETAINER_EXPIRING: 'retainer.renewing',
  CLIENT_QUIET: 'client.quiet',
};

/** Which event an Activity row is, if any. Checked against each verb's own route. */
export function eventForActivity(a: { entityType: string; verb: string }): WebhookEvent | null {
  switch (a.verb) {
    case 'outreach_added':
      return 'lead.created';
    case 'outreach_promoted':
      return 'lead.promoted';
    case 'proposal_created':
      return a.entityType === 'Proposal' ? 'deal.created' : null;
    case 'proposal_won':
      return a.entityType === 'Proposal' ? 'deal.won' : null;
    case 'proposal_lost':
      return a.entityType === 'Proposal' ? 'deal.lost' : null;
    // A person's new task; a recurring copy (task_repeated) is not news.
    case 'task_created':
      return a.entityType === 'Task' ? 'task.created' : null;
    case 'task_completed':
      return a.entityType === 'Task' ? 'task.done' : null;
    case 'project_created':
      return 'project.created';
    case 'project_delivered':
      return 'project.delivered';
    case 'retainer_created':
      return 'retainer.created';
    case 'retainer_stopped':
      return 'retainer.stopped';
    case 'retainer_resumed':
      return 'retainer.resumed';
    case 'proforma_generated':
      return 'proforma.generated';
    case 'created':
      return a.entityType === 'Invoice' ? 'invoice.raised' : null;
    case 'payment_received':
    case 'fully_paid':
      return a.entityType === 'Invoice' ? 'payment.received' : null;
    default:
      return null;
  }
}

export const eventForAlert = (rule: string): WebhookEvent | null => ALERT_EVENTS[rule] ?? null;

// ── The payload ──────────────────────────────────────────────────────────────

export type WebhookPayload = {
  id: string;
  event: WebhookEvent | 'test';
  occurredAt: string;
  organization: string;
  /** One plain line: what the Slack format posts. */
  summary: string;
  data: Record<string, unknown>;
  link: string | null;
};

const appUrl = () => (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
const abs = (path: string | null) => (path ? `${appUrl()}${path}` : null);
const n = (v: Prisma.Decimal | number | null | undefined) => (v == null ? null : Number(v));

/** "₹55,000", "₹1.2L", "₹2.5Cr". */
export function rupeesShort(v: number | null): string {
  if (v == null) return '';
  if (v >= 1e7) return `₹${(v / 1e7).toFixed(1).replace(/\.0$/, '')}Cr`;
  if (v >= 1e5) return `₹${(v / 1e5).toFixed(1).replace(/\.0$/, '')}L`;
  return `₹${Math.round(v).toLocaleString('en-IN')}`;
}

const kindWord = (k: string) => (k === 'RETAINER' ? 'retainer' : 'project');
const ownerBit = (o: { name: string } | null | undefined) => (o ? ` (${o.name})` : '');
const ref = (r: { id: string; name: string } | null | undefined) => (r ? { id: r.id, name: r.name } : null);

type Built = { summary: string; data: Record<string, unknown>; link: string | null } | null;

/** What one event says, read fresh from its record. Null when the record is gone. */
async function buildFromActivity(
  event: WebhookEvent,
  a: { entityType: string; entityId: string; payload: Prisma.JsonValue },
  orgId: string,
): Promise<Built> {
  const p = (a.payload && typeof a.payload === 'object' && !Array.isArray(a.payload) ? a.payload : {}) as Record<string, unknown>;
  switch (event) {
    case 'lead.created': {
      const l = await prisma.outreachEntry.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: { id: true, name: true, status: true, vertical: true, source: true, owner: { select: { id: true, name: true } } },
      });
      if (!l) return null;
      return {
        summary: `New lead: ${l.name}${ownerBit(l.owner)}`,
        data: { lead: { id: l.id, name: l.name }, status: l.status, industry: l.vertical, source: l.source, owner: ref(l.owner) },
        link: abs('/outreach'),
      };
    }
    case 'lead.promoted': {
      const c = await prisma.company.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: { id: true, name: true, status: true, owner: { select: { id: true, name: true } } },
      });
      if (!c) return null;
      return {
        summary: `Lead became a company: ${c.name}${ownerBit(c.owner)}`,
        data: { company: { id: c.id, name: c.name }, status: c.status, owner: ref(c.owner) },
        link: abs(rawLinkFor('Company', c.id)),
      };
    }
    case 'deal.created':
    case 'deal.won':
    case 'deal.lost': {
      const d = await prisma.proposal.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: {
          id: true,
          kind: true,
          stage: true,
          company: { select: { id: true, name: true } },
          owner: { select: { id: true, name: true } },
          wonVersionId: true,
          versions: { orderBy: { n: 'desc' }, take: 1, select: { id: true, value: true } },
        },
      });
      if (!d) return null;
      let value: number | null = null;
      if (event === 'deal.won') {
        const won = d.wonVersionId
          ? await prisma.proposalVersion.findUnique({ where: { id: d.wonVersionId }, select: { value: true } })
          : d.versions[0];
        value = n(won?.value);
      }
      const what = `${d.company.name}, ${kindWord(d.kind)}`;
      const summary =
        event === 'deal.won'
          ? `🎉 Deal won: ${what}${value != null ? `, ${rupeesShort(value)}${d.kind === 'RETAINER' ? '/month' : ''}` : ''}${ownerBit(d.owner)}`
          : event === 'deal.lost'
            ? `Deal lost: ${what}${ownerBit(d.owner)}`
            : `New deal: ${what}${ownerBit(d.owner)}`;
      return {
        summary,
        data: {
          deal: { id: d.id },
          client: ref(d.company),
          kind: d.kind,
          stage: d.stage,
          owner: ref(d.owner),
          ...(event === 'deal.won' ? { value, valuePer: d.kind === 'RETAINER' ? 'month' : 'project' } : {}),
        },
        link: abs(rawLinkFor('Company', d.company.id)),
      };
    }
    case 'task.created':
    case 'task.done': {
      const t = await prisma.task.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: {
          id: true,
          title: true,
          status: true,
          dueDate: true,
          assigneeId: true,
          company: { select: { id: true, name: true } },
          assignees: { orderBy: { assignedAt: 'asc' }, select: { user: { select: { id: true, name: true } } } },
        },
      });
      if (!t) return null;
      // The lead first, as everywhere in the app.
      const people = t.assignees.map((x) => x.user).sort((x, y) => (x.id === t.assigneeId ? -1 : y.id === t.assigneeId ? 1 : 0));
      const who = people.length ? ` (${people.map((x) => x.name).join(', ')})` : '';
      const forWhom = t.company ? ` for ${t.company.name}` : '';
      return {
        summary: event === 'task.done' ? `✅ Task done: ${t.title}${forWhom}${who}` : `New task: ${t.title}${forWhom}${who}`,
        data: {
          task: { id: t.id, title: t.title },
          status: t.status,
          dueDate: t.dueDate.toISOString().slice(0, 10),
          client: ref(t.company),
          assignees: people.map(ref),
        },
        link: abs(taskLink(t.id)),
      };
    }
    case 'project.created':
    case 'project.delivered': {
      const pr = await prisma.project.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: { id: true, name: true, status: true, company: { select: { id: true, name: true } }, owner: { select: { id: true, name: true } } },
      });
      if (!pr) return null;
      return {
        summary: `${event === 'project.delivered' ? 'Project delivered' : 'Project started'}: ${pr.name}${pr.company ? ` for ${pr.company.name}` : ''}${ownerBit(pr.owner)}`,
        data: { project: { id: pr.id, name: pr.name }, status: pr.status, client: ref(pr.company), owner: ref(pr.owner) },
        link: abs(rawLinkFor('Project', pr.id)),
      };
    }
    case 'retainer.created':
    case 'retainer.stopped':
    case 'retainer.resumed': {
      const r = await prisma.retainer.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: { id: true, status: true, startDate: true, company: { select: { id: true, name: true } }, owner: { select: { id: true, name: true } } },
      });
      if (!r) return null;
      const word = event === 'retainer.stopped' ? 'Retainer stopped' : event === 'retainer.resumed' ? 'Retainer resumed' : 'Retainer started';
      return {
        summary: `${word}: ${r.company.name}${ownerBit(r.owner)}`,
        data: { retainer: { id: r.id }, client: ref(r.company), status: r.status, startDate: r.startDate.toISOString().slice(0, 10), owner: ref(r.owner) },
        link: abs(rawLinkFor('Retainer', r.id)),
      };
    }
    case 'invoice.raised':
    case 'payment.received': {
      const inv = await prisma.invoice.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: { id: true, number: true, amount: true, gstAmount: true, total: true, dueAt: true, status: true, company: { select: { id: true, name: true } } },
      });
      if (!inv) return null;
      if (event === 'payment.received') {
        const amount = typeof p.paymentAmount === 'number' ? p.paymentAmount : null;
        const fully = inv.status === 'PAID';
        return {
          summary: `💰 Payment received: ${inv.company.name}, ${rupeesShort(amount)} on ${inv.number}${fully ? ' (fully paid)' : ''}`,
          data: { invoice: { id: inv.id, number: inv.number }, client: ref(inv.company), amount, fullyPaid: fully },
          link: abs(rawLinkFor('Company', inv.company.id)),
        };
      }
      const amount = n(inv.total) ?? (n(inv.amount) ?? 0) + (n(inv.gstAmount) ?? 0);
      return {
        summary: `Invoice ${inv.number} raised: ${inv.company.name}, ${rupeesShort(amount)}`,
        data: {
          invoice: { id: inv.id, number: inv.number },
          client: ref(inv.company),
          amount,
          beforeGst: n(inv.amount),
          dueDate: inv.dueAt.toISOString().slice(0, 10),
        },
        link: abs(rawLinkFor('Company', inv.company.id)),
      };
    }
    case 'proforma.generated': {
      const pf = await prisma.proforma.findFirst({
        where: { id: a.entityId, organizationId: orgId },
        select: { id: true, number: true, amount: true, total: true, validTill: true, company: { select: { id: true, name: true } } },
      });
      if (!pf) return null;
      const amount = n(pf.total) ?? n(pf.amount);
      return {
        summary: `Proforma ${pf.number}: ${pf.company.name}, ${rupeesShort(amount)}`,
        data: { proforma: { id: pf.id, number: pf.number }, client: ref(pf.company), amount, validTill: pf.validTill.toISOString().slice(0, 10) },
        link: abs(rawLinkFor('Company', pf.company.id)),
      };
    }
    default:
      return null;
  }
}

/** The Clients events, from the alert's record. The alert's message is never sent: it can carry a person's note. */
async function buildFromAlert(event: WebhookEvent, al: { entityType: string; entityId: string }, orgId: string): Promise<Built> {
  if (event === 'client.quiet') {
    const c = await prisma.company.findFirst({
      where: { id: al.entityId, organizationId: orgId },
      select: { id: true, name: true, owner: { select: { id: true, name: true } } },
    });
    if (!c) return null;
    return {
      summary: `${c.name} has gone quiet${ownerBit(c.owner)}`,
      data: { client: ref(c), owner: ref(c.owner) },
      link: abs(rawLinkFor('Company', c.id)),
    };
  }
  const r = await prisma.retainer.findFirst({
    where: { id: al.entityId, organizationId: orgId },
    select: { id: true, renewalDate: true, company: { select: { id: true, name: true } }, owner: { select: { id: true, name: true } } },
  });
  if (!r) return null;
  if (event === 'retainer.renewing') {
    const on = r.renewalDate ? r.renewalDate.toISOString().slice(0, 10) : null;
    return {
      summary: `${r.company.name}’s retainer is up for renewal${on ? ` on ${on}` : ''}${ownerBit(r.owner)}`,
      data: { retainer: { id: r.id }, client: ref(r.company), renewalDate: on, owner: ref(r.owner) },
      link: abs(rawLinkFor('Retainer', r.id)),
    };
  }
  return {
    summary: `🔴 ${r.company.name}: client health is Red${ownerBit(r.owner)}`,
    data: { retainer: { id: r.id }, client: ref(r.company), health: 'RED', owner: ref(r.owner) },
    link: abs(rawLinkFor('Retainer', r.id)),
  };
}

// ── Safety: where it may go ──────────────────────────────────────────────────

const v4ToInt = (ip: string) => ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
const inV4 = (ip: string, base: string, bits: number) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((v4ToInt(ip) & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
};
const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, and the cloud metadata address 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3], // multicast and reserved, up to 255.255.255.255
];

/** Private, loopback, link-local, metadata, multicast or otherwise not the public internet. */
export function isPrivateAddress(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return PRIVATE_V4.some(([base, bits]) => inV4(ip, base, bits));
  if (kind === 6) {
    const low = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (low === '::' || low === '::1') return true;
    const first = parseInt(low.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (and fd00:ec2::254, the metadata address)
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (low.startsWith('64:ff9b:') || low.startsWith('2001:db8:') || low.startsWith('100::')) return true;
    return false;
  }
  return true;
}

/** Why this address may not be a webhook, or null when it may. Resolves the name. */
export async function webhookUrlProblem(raw: string): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return 'That is not a web address.';
  }
  if (u.protocol !== 'https:') return 'Use an https:// address.';
  if (u.username || u.password) return 'Leave the user name and password out of the address.';
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) return isPrivateAddress(host) ? 'That address is on a private network. Use a public https:// address.' : null;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return 'That address is on a private network. Use a public https:// address.';
  }
  const addresses = await new Promise<LookupAddress[]>((resolve) =>
    dnsLookup(host, { all: true }, (err, found) => resolve(err ? [] : found)),
  );
  if (addresses.length === 0) return 'That address could not be found.';
  if (addresses.some((a) => isPrivateAddress(a.address))) return 'That address is on a private network. Use a public https:// address.';
  return null;
}

/**
 * The socket's own DNS lookup, refusing private addresses at connect time —
 * so a name checked at save that later points inside the network is refused.
 */
function safeLookup(hostname: string, options: any, callback: (...args: any[]) => void): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err);
    const list = (addresses ?? []).filter((a) => !isPrivateAddress(a.address));
    if (list.length === 0 || list.length !== addresses.length) {
      return callback(Object.assign(new Error('Refused: the address is on a private network.'), { code: 'EPRIVATE' }));
    }
    if (options?.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

// ── Signing and sending ──────────────────────────────────────────────────────

export const newWebhookSecret = () => `whsec_${randomBytes(32).toString('base64url')}`;

export const signBody = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** The body for a webhook's format: the JSON event, or Slack's (and Google Chat's) one line of text. */
export function renderBody(format: WebhookFormat, payload: WebhookPayload): string {
  if (format === 'SLACK') return JSON.stringify({ text: payload.link ? `${payload.summary}\n${payload.link}` : payload.summary });
  return JSON.stringify(payload);
}

export type SendResult = { status: number | null; error: string | null };

/** One POST, 10 seconds at most. Exported for tests to stand in for. */
export const transport = {
  post(url: string, body: string, headers: Record<string, string>): Promise<SendResult> {
    return new Promise((resolve) => {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        resolve({ status: null, error: 'Not a web address.' });
        return;
      }
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (u.protocol !== 'https:' || (net.isIP(host) && isPrivateAddress(host))) {
        resolve({ status: null, error: 'Refused: not a public https:// address.' });
        return;
      }
      const req = https.request(
        u,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Length': Buffer.byteLength(body).toString() },
          timeout: TIMEOUT_MS,
          lookup: safeLookup as never,
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? null, error: null }));
          res.on('error', () => resolve({ status: res.statusCode ?? null, error: null }));
        },
      );
      req.on('timeout', () => req.destroy(Object.assign(new Error('No answer within 10 seconds.'), { code: 'ETIMEDOUT' })));
      req.on('error', (e) => resolve({ status: null, error: e.message.slice(0, 300) }));
      req.end(body);
    });
  },
};

const ok = (status: number | null) => status !== null && status >= 200 && status < 300;

/** The headers every request carries. */
export function webhookHeaders(secret: string, body: string, event: string, deliveryId: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'User-Agent': 'Flowzen-Webhooks/1.0',
    'X-Flowzen-Event': event,
    'X-Flowzen-Delivery': deliveryId,
    'X-Flowzen-Signature': signBody(secret, body),
  };
}

/** One bell for the Management person who made it, once (an open one is reworded, never repeated). */
async function bellPaused(hook: Pick<Webhook, 'organizationId' | 'createdById' | 'name'>): Promise<void> {
  const message = `Webhook “${hook.name}” paused itself after ${PAUSE_AFTER} failed sends in a row. Check its address in Settings → API, then resume it.`;
  const open = await prisma.alert.findFirst({
    where: { organizationId: hook.organizationId, rule: WEBHOOK_PAUSED_RULE, entityType: 'WebhookPaused', entityId: hook.createdById, resolvedAt: null },
    select: { id: true },
  });
  if (open) await prisma.alert.update({ where: { id: open.id }, data: { message } });
  else {
    await prisma.alert.create({
      data: {
        organizationId: hook.organizationId,
        rule: WEBHOOK_PAUSED_RULE,
        severity: AlertSeverity.MED,
        entityType: 'WebhookPaused',
        entityId: hook.createdById,
        message,
      },
    });
  }
  forgetAlertClauses(hook.organizationId);
  emitToUser(hook.createdById, 'notification:new', null);
}

/**
 * Send one delivery and record what happened. A test send (`counts: false`)
 * never moves the failure streak, so trying a fixed address cannot pause it.
 */
export async function deliver(
  d: { id: string; event: string; payload: Prisma.JsonValue; tries: number },
  hook: Pick<Webhook, 'id' | 'organizationId' | 'createdById' | 'name' | 'url' | 'format' | 'secretEnc'>,
  opts: { counts?: boolean; now?: Date } = {},
): Promise<SendResult> {
  const counts = opts.counts ?? true;
  const now = opts.now ?? new Date();
  const payload = d.payload as unknown as WebhookPayload;
  const body = renderBody(hook.format, payload);
  let result: SendResult;
  try {
    result = await transport.post(hook.url, body, webhookHeaders(decryptSecret(hook.secretEnc), body, d.event, d.id));
  } catch (e) {
    result = { status: null, error: e instanceof Error ? e.message.slice(0, 300) : 'Could not send.' };
  }
  const tries = d.tries + 1;
  if (ok(result.status)) {
    await prisma.webhookDelivery.update({
      where: { id: d.id },
      data: { status: 'SENT', tries, sentAt: now, lastStatusCode: result.status, lastError: null },
    });
    if (counts) await prisma.webhook.update({ where: { id: hook.id }, data: { failStreak: 0 } });
    return result;
  }
  const final = !counts || tries >= MAX_TRIES;
  await prisma.webhookDelivery.update({
    where: { id: d.id },
    data: {
      status: final ? 'FAILED' : 'PENDING',
      tries,
      nextTryAt: final ? now : new Date(now.getTime() + RETRY_DELAYS_MS[tries - 1]),
      lastStatusCode: result.status,
      lastError: result.error ?? (result.status ? `Answered ${result.status}` : 'No answer'),
    },
  });
  if (counts) {
    const after = await prisma.webhook.update({
      where: { id: hook.id },
      data: { failStreak: { increment: 1 } },
      select: { failStreak: true, active: true },
    });
    if (after.active && after.failStreak >= PAUSE_AFTER) {
      // Only the first to cross the line pauses it and rings the bell.
      const paused = await prisma.webhook.updateMany({ where: { id: hook.id, active: true }, data: { active: false, pausedAt: now } });
      if (paused.count > 0) await bellPaused(hook);
    }
  }
  return result;
}

// ── The worker's two jobs ────────────────────────────────────────────────────

const after = (at: Date, id: string, column: 'at' | 'raisedAt') => ({
  OR: [{ [column]: { gt: at } }, { [column]: at, id: { gt: id } }],
});

/**
 * Read each organisation's new Activity rows and newly raised Alerts since its
 * cursor, and queue a delivery for every webhook that wants each event. A
 * first run starts the cursor when the organisation's first webhook was made:
 * nothing from before any webhook existed is sent, and nothing after is missed
 * while the worker waits for its next minute. A webhook is only sent events
 * from after it was made.
 */
export async function collectEvents(now = new Date()): Promise<number> {
  const orgs = await prisma.webhook.findMany({ distinct: ['organizationId'], select: { organizationId: true } });
  let queued = 0;
  const upTo = new Date(now.getTime() - SETTLE_MS);
  for (const { organizationId: orgId } of orgs) {
    let cursor = await prisma.webhookCursor.findUnique({ where: { organizationId: orgId } });
    if (!cursor) {
      const first = await prisma.webhook.findFirst({ where: { organizationId: orgId }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
      const from = first?.createdAt ?? upTo;
      cursor = await prisma.webhookCursor.create({ data: { organizationId: orgId, lastActivityAt: from, lastAlertAt: from } });
    }
    const [org, hooks, activities, alerts] = await Promise.all([
      prisma.organization.findUnique({ where: { id: orgId }, select: { name: true, apiEnabled: true } }),
      prisma.webhook.findMany({ where: { organizationId: orgId, active: true }, select: { id: true, events: true, createdAt: true } }),
      prisma.activity.findMany({
        where: { organizationId: orgId, at: { lte: upTo }, ...after(cursor.lastActivityAt, cursor.lastActivityId, 'at') },
        orderBy: [{ at: 'asc' }, { id: 'asc' }],
        take: 500,
        select: { id: true, entityType: true, entityId: true, verb: true, payload: true, at: true },
      }),
      prisma.alert.findMany({
        where: {
          organizationId: orgId,
          rule: { in: Object.keys(ALERT_EVENTS) },
          raisedAt: { lte: upTo },
          ...after(cursor.lastAlertAt, cursor.lastAlertId, 'raisedAt'),
        },
        orderBy: [{ raisedAt: 'asc' }, { id: 'asc' }],
        take: 200,
        select: { id: true, rule: true, entityType: true, entityId: true, raisedAt: true },
      }),
    ]);
    // "Allow API keys" off stops webhooks too: the cursor moves on, nothing is queued.
    const sending = Boolean(org?.apiEnabled) && hooks.length > 0;
    const queue = async (event: WebhookEvent, sourceType: 'Activity' | 'Alert', sourceId: string, occurredAt: Date, build: () => Promise<Built>) => {
      const wants = hooks.filter((h) => h.events.includes(event) && h.createdAt <= occurredAt);
      if (wants.length === 0) return;
      const built = await build();
      if (!built) return;
      const payload: WebhookPayload = {
        id: `evt_${sourceId}`,
        event,
        occurredAt: occurredAt.toISOString(),
        organization: org?.name ?? '',
        ...built,
      };
      const { count } = await prisma.webhookDelivery.createMany({
        data: wants.map((h) => ({ webhookId: h.id, event, sourceType, sourceId, payload: payload as never, nextTryAt: now })),
        skipDuplicates: true,
      });
      queued += count;
    };
    if (sending) {
      for (const a of activities) {
        const event = eventForActivity(a);
        if (event) await queue(event, 'Activity', a.id, a.at, () => buildFromActivity(event, a, orgId));
      }
      for (const al of alerts) {
        const event = eventForAlert(al.rule);
        if (event) await queue(event, 'Alert', al.id, al.raisedAt, () => buildFromAlert(event, al, orgId));
      }
    }
    const lastA = activities[activities.length - 1];
    const lastAl = alerts[alerts.length - 1];
    if (lastA || lastAl) {
      await prisma.webhookCursor.update({
        where: { organizationId: orgId },
        data: {
          ...(lastA ? { lastActivityAt: lastA.at, lastActivityId: lastA.id } : {}),
          ...(lastAl ? { lastAlertAt: lastAl.raisedAt, lastAlertId: lastAl.id } : {}),
        },
      });
    }
  }
  return queued;
}

/** Send what is due: queued and retrying deliveries of working webhooks in organisations with the API on. */
export async function sendDue(now = new Date()): Promise<number> {
  const due = await prisma.webhookDelivery.findMany({
    where: {
      status: 'PENDING',
      nextTryAt: { lte: now },
      webhook: { active: true, organization: { apiEnabled: true } },
    },
    orderBy: { nextTryAt: 'asc' },
    take: 50,
    select: {
      id: true,
      event: true,
      payload: true,
      tries: true,
      webhook: { select: { id: true, organizationId: true, createdById: true, name: true, url: true, format: true, secretEnc: true, active: true } },
    },
  });
  let sent = 0;
  for (const d of due) {
    // Paused by an earlier delivery in this batch: leave the rest queued.
    const still = await prisma.webhook.findUnique({ where: { id: d.webhook.id }, select: { active: true } });
    if (!still?.active) continue;
    const r = await deliver(d, d.webhook, { now });
    if (ok(r.status)) sent++;
  }
  return sent;
}

/** Delivery logs older than 30 days (the daily API clean-up). */
export async function cleanUpWebhookDeliveries(now = new Date()): Promise<number> {
  const { count } = await prisma.webhookDelivery.deleteMany({
    where: { createdAt: { lt: new Date(now.getTime() - DELIVERY_KEEP_DAYS * 86_400_000) } },
  });
  return count;
}

let running = false;
/** One pass: collect, then send. Never two at once (a slow address can take ten seconds). */
export async function runWebhooks(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    await collectEvents(now);
    await sendDue(now);
  } catch (e) {
    logger.error(`Webhooks run failed: ${e instanceof Error ? (e.stack ?? e.message) : e}`);
  } finally {
    running = false;
  }
}
