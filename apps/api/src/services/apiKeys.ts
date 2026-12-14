import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PermissionKey } from '@flowzen/shared';
import { hasPermission, type UserSession } from '../middleware/auth.js';

/**
 * API keys (API Plan 1): what one looks like, how it is stored, and what it may
 * do.
 *
 * A key is `fz_live_` and 32 random bytes in base62. Only an HMAC of it is
 * kept, keyed with API_KEY_PEPPER from the environment, so the database on its
 * own cannot be turned back into working keys. The admin sees the whole key
 * once, when it is made, and only its visible start after that.
 *
 * A key acts as the person who made it. Its scopes say which of that person's
 * powers it carries, and each scope is re-checked against their permissions on
 * every request — a key cannot do more than its creator can do today.
 */

export const KEY_PREFIX = 'fz_live_';

/** The most keys an organisation may have working at once. Revoked and expired ones do not count. */
export const MAX_ACTIVE_KEYS = 20;

/** How long a new key lasts. */
export const EXPIRY_DAYS = { '30d': 30, '90d': 90, '1y': 365, never: null } as const;
export type ExpiryChoice = keyof typeof EXPIRY_DAYS;

// ── Scopes ───────────────────────────────────────────────────────────────────

/**
 * Every scope a key can carry, and the app permission its creator needs for
 * it. Any one of `needs` is enough: `tasks:read` is open to anybody who holds
 * their own work, and how WIDE it reads (their own, their department, the
 * whole studio) is decided by the same rules as the app.
 *
 * Never available, at any price: salaries and cost rates, people
 * administration, Settings, deleting anything, usage tracking, Zen, and
 * invoices, proformas and payments. There is no scope for any of them, so no
 * key can be given one. A retainer's fee and a project's quote are set
 * through work:write, by the same route and rules as the app's forms.
 */
export const API_SCOPES = [
  {
    key: 'tasks:read',
    group: 'Tasks',
    label: 'Read tasks',
    description: 'List and open tasks, and the internal projects they sit in.',
    needs: ['work.own', 'work.team', 'work.all'],
  },
  {
    key: 'tasks:write',
    group: 'Tasks',
    label: 'Create and update tasks',
    description: 'Create tasks; change title, notes, due date, priority, people and status. Never delete.',
    needs: ['work.own', 'work.team', 'work.all'],
  },
  {
    key: 'work:read',
    group: 'Work',
    label: 'Read projects and retainers',
    description: 'Retainers, one-time projects and internal projects: names, dates and progress. Fees only with Read invoices and payments too.',
    needs: ['work.all'],
  },
  {
    key: 'work:write',
    group: 'Work',
    label: 'Create and manage retainers and projects',
    description:
      'Start retainers and one-time projects; change dates, fee, owner and status; stop and resume retainers; add pieces of work and milestones. Never delete.',
    needs: ['company.write'],
  },
  {
    key: 'clients:read',
    group: 'Clients',
    label: 'Read companies',
    description: 'Companies and their contacts.',
    needs: ['company.read'],
  },
  {
    key: 'clients:write',
    group: 'Clients',
    label: 'Add and edit companies',
    description: 'Add companies and contacts, edit them, and turn an Interested lead into a company. Never delete.',
    needs: ['company.write'],
  },
  {
    key: 'leads:read',
    group: 'Leads',
    label: 'Read outreach leads',
    description: 'The outreach list.',
    needs: ['company.read'],
  },
  {
    key: 'leads:write',
    group: 'Leads',
    label: 'Add and update leads',
    description: 'Add leads, edit their details, change their status and next step, and log a touch. Never delete.',
    needs: ['company.write'],
  },
  {
    key: 'pipeline:read',
    group: 'Pipeline',
    label: 'Read deals',
    description: 'Deals and their stages. Values only for people who may see them.',
    needs: ['pipeline.read'],
  },
  {
    key: 'pipeline:write',
    group: 'Pipeline',
    label: 'Log touches on deals',
    description: 'Log a touch and set the next step.',
    needs: ['pipeline.write'],
  },
  {
    key: 'pipeline:manage',
    group: 'Pipeline',
    label: 'Run deals',
    description:
      'Put deals on the pipeline, send new prices, mark Verbal yes, win, lose and reopen them, and change owner, kind, scope and probability. Never delete.',
    needs: ['pipeline.write'],
  },
  {
    key: 'calendar:read',
    group: 'Calendar',
    label: 'Read the calendar',
    description: 'Meetings and shoots. Google busy time shows only as "Busy".',
    needs: ['work.own'],
  },
  {
    key: 'calendar:write',
    group: 'Calendar',
    label: 'Book and move events',
    description: 'Book meetings and shoots, and move them. Never cancel or delete.',
    needs: ['work.own'],
  },
  {
    key: 'money:read',
    group: 'Money',
    label: 'Read invoices and payments',
    description: 'Invoices, proformas, payments and what is owed. Amounts only for people who may see figures.',
    needs: ['money.status'],
  },
  // API Plan 3. New powers are new boxes, so a key made before them never
  // gains them silently; `added` lets the key list say "New boxes available".
  {
    key: 'health:write',
    group: 'Work',
    label: 'Set client health',
    description: 'Mark a retainer client’s month Green, Amber or Red, with a short note. A Red month raises the same alert as in the app.',
    needs: ['work.all'],
    added: '2026-12-02',
  },
  {
    key: 'assets:read',
    group: 'Assets',
    label: 'Read assets and small items',
    description: 'The equipment register, who holds what, your own kit, and small items with their counts. Prices only for people who may see figures.',
    needs: ['work.own'],
    added: '2026-12-02',
  },
  {
    key: 'assets:write',
    group: 'Assets',
    label: 'Take, return and manage kit',
    description:
      'Take and put back small items; report a problem with, or hand back, kit you hold. For asset managers: check out, check in, assign and hand on kit, and add or record small items. Never create, retire or delete.',
    needs: ['work.own'],
    added: '2026-12-02',
  },
  // API Plan 4: the API is Management's, with more powers. Each is its own
  // box, so a key that only adds leads cannot also record payments.
  {
    key: 'tasks:delete',
    group: 'Tasks',
    label: 'Delete tasks',
    description: 'Delete a task. It goes to Trash and can be put back from there. An AI app asks you before it deletes.',
    needs: ['work.own'],
    added: '2026-12-05',
  },
  {
    key: 'leads:delete',
    group: 'Leads',
    label: 'Delete leads',
    description: 'Delete an outreach lead. It goes to Trash and can be put back from there. An AI app asks you before it deletes.',
    needs: ['company.write'],
    added: '2026-12-05',
  },
  {
    key: 'proformas:write',
    group: 'Money',
    label: 'Raise and edit proformas',
    description: 'Raise a proforma, raise the month’s retainer proformas, and edit a proforma. Never cancel one. An AI app asks you first.',
    needs: ['money.figures'],
    added: '2026-12-05',
  },
  {
    key: 'invoices:write',
    group: 'Money',
    label: 'Record invoices and payments',
    description: 'Record a Tally invoice and edit it, record a payment and correct it. Never cancel an invoice or delete a payment. An AI app asks you first.',
    needs: ['money.figures'],
    added: '2026-12-05',
  },
  {
    key: 'usage:read',
    group: 'Management',
    label: 'Read usage',
    description: 'Who has used Flowzen, and how much, over the last 7 or 30 days.',
    needs: ['setup.admin'],
    added: '2026-12-05',
  },
  {
    key: 'founder:read',
    group: 'Management',
    label: 'Read the Founder page',
    description: 'Business trends with income and profit across all clients. Needs your own Founder page switch too.',
    needs: ['founder.view'],
    added: '2026-12-05',
  },
  {
    key: 'subscriptions:read',
    group: 'Management',
    label: 'Read subscriptions',
    description: 'The platforms the studio pays for, and their invoices.',
    needs: ['setup.admin'],
    added: '2026-12-05',
  },
  {
    key: 'subscriptions:write',
    group: 'Management',
    label: 'Add and edit subscriptions',
    description: 'Add a subscription invoice with its file, edit one, and rename, cancel or reactivate a platform. Never delete.',
    needs: ['setup.admin'],
    added: '2026-12-05',
  },
  {
    key: 'assets:manage',
    group: 'Assets',
    label: 'Add and edit assets',
    description: 'Put new kit on the register and edit an item. Never retire, sell or delete one.',
    needs: ['asset.manage'],
    added: '2026-12-05',
  },
] as const satisfies readonly {
  key: string;
  group: string;
  label: string;
  description: string;
  needs: readonly PermissionKey[];
  /** When the box first existed (YYYY-MM-DD). Keys made before it never have it ticked for them. */
  added?: string;
}[];

export type ApiScope = (typeof API_SCOPES)[number]['key'];

/** A box as the key and connector screens show it, with the day it first existed when it is a later one. */
export const scopeInfo = () =>
  API_SCOPES.map((s) => ({
    key: s.key,
    group: s.group,
    label: s.label,
    description: s.description,
    added: 'added' in s ? s.added : null,
  }));

export const SCOPE_KEYS = API_SCOPES.map((s) => s.key) as [ApiScope, ...ApiScope[]];

export const isScope = (v: unknown): v is ApiScope => typeof v === 'string' && (SCOPE_KEYS as string[]).includes(v);

type ScopeUser = Pick<UserSession, 'userId' | 'organizationId' | 'preset' | 'permissions' | 'active'>;

/** Whether this person holds the permission a scope needs. */
export const scopeAllowed = (user: ScopeUser, scope: ApiScope): boolean =>
  API_SCOPES.find((s) => s.key === scope)!.needs.some((p) => hasPermission(user as UserSession, p));

/** The scopes this person could tick on a key — the creator's side of "scope ∩ permission". */
export const scopesFor = (user: ScopeUser): ApiScope[] => SCOPE_KEYS.filter((s) => scopeAllowed(user, s));

/**
 * What a key may actually do right now: the scopes ticked on it that its
 * creator still holds the permission for. Stored values that are not scopes
 * any more are dropped rather than trusted.
 */
export const effectiveScopes = (stored: readonly string[], user: ScopeUser): ApiScope[] =>
  SCOPE_KEYS.filter((s) => stored.includes(s) && scopeAllowed(user, s));

// ── The key itself ───────────────────────────────────────────────────────────

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 32 bytes is 256 bits; 43 base62 characters hold 256.03 of them. */
const SECRET_LENGTH = 43;

/** Bytes as base62, left-padded so every key is the same length. */
export function base62(bytes: Buffer): string {
  let n = BigInt(`0x${bytes.toString('hex') || '0'}`);
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(SECRET_LENGTH, '0');
}

/** The shape every key has. Anything else is refused before the database is asked. */
export const KEY_PATTERN = new RegExp(`^${KEY_PREFIX}[0-9A-Za-z]{${SECRET_LENGTH}}$`);

/** A server without API_KEY_PEPPER in production cannot make or check keys. */
export class ApiKeysUnavailable extends Error {
  constructor() {
    super('API keys are not set up on this server: API_KEY_PEPPER is missing or too short.');
  }
}

/**
 * The secret mixed into every key's hash.
 *
 * Required in production — a missing one is a deployment mistake, and keys
 * hashed without it would all stop working the day it is added. Development
 * and tests get a fixed stand-in so nobody needs a .env line to run the app.
 */
export function pepper(): string {
  const value = process.env.API_KEY_PEPPER?.trim();
  if (value && value.length >= 32) return value;
  if (process.env.NODE_ENV === 'production') throw new ApiKeysUnavailable();
  return 'flowzen-development-api-key-pepper-not-for-production';
}

export const hashKey = (key: string): string => createHmac('sha256', pepper()).update(key).digest('hex');

/** Two hashes compared without leaking, through timing, how much of them matched. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** A new key: the whole of it (shown once), what is stored, and the visible start. */
export function generateKey(): { key: string; keyHash: string; prefix: string } {
  const key = `${KEY_PREFIX}${base62(randomBytes(32))}`;
  return { key, keyHash: hashKey(key), prefix: key.slice(0, KEY_PREFIX.length + 8) };
}

/** When a key made now with this choice stops working, or null for never. */
export function expiryFrom(choice: ExpiryChoice, now = new Date()): Date | null {
  const days = EXPIRY_DAYS[choice];
  return days === null ? null : new Date(now.getTime() + days * 86_400_000);
}

export type KeyStatus = 'active' | 'revoked' | 'expired';

export const keyStatus = (key: { revokedAt: Date | null; expiresAt: Date | null }, now = new Date()): KeyStatus =>
  key.revokedAt ? 'revoked' : key.expiresAt && key.expiresAt <= now ? 'expired' : 'active';
