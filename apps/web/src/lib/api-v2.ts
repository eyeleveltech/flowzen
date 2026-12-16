/**
 * The v2 API client.
 *
 * Typed against the endpoints rebuilt on the v2 schema. The shapes here mirror
 * docs/FLOWZEN-MASTER-PLAN.md §3, so a field's meaning is the same on both sides
 * of the wire.
 *
 * Money arrives as a STRING and stays one. Parsing a rupee figure into a
 * JavaScript number to display it is how an invoice ends up a paisa out, and an
 * invoice off by a paisa is a dispute.
 */

import { loginHref } from './next-path';
import { announceTaskWrite } from './task-sync';
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';

/**
 * An absolute URL for something the BROWSER fetches directly — a PDF the person
 * downloads, rather than JSON this module parses.
 *
 * Exported so no screen writes its own base URL. One did, with a different
 * fallback port, which meant its download link worked only when the environment
 * variable happened to be set.
 */
export const fileUrl = (path: string): string => `${API_URL}${path}`;

export type FieldError = { field: string; message: string };

/** A rule was broken. Carries every field at once so a form can show them all. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fieldErrors: FieldError[] = [],
    readonly data?: unknown,
    readonly code?: string,
    /**
     * The underlying system's own words, when there are any — an SMTP server's
     * "535 authentication failed", say. Kept apart from `message`, which is ours:
     * paraphrasing it would throw away the only clue somebody can act on, and
     * showing it alone would put a protocol error in front of a person.
     */
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** The message for one field, if the server named it. */
  forField(field: string): string | undefined {
    return this.fieldErrors.find((e) => e.field === field)?.message;
  }
}

/**
 * The body of an answer. Something in front of the API (a proxy, a load
 * balancer) answers a failure with an HTML page, and parsing that put
 * "Unexpected token <" in front of a person. A plain sentence now.
 */
type Payload = { error?: string; fieldErrors?: FieldError[]; data?: unknown; code?: string; detail?: string };

function parsePayload(response: Response, text: string): Payload {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(
      response.ok
        ? 'The server sent an answer that could not be read. Try again.'
        : `The server is not answering properly (${response.status}). Try again in a minute.`,
      response.status,
    );
  }
}

async function request<T>(
  endpoint: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${API_URL}${endpoint}`, {
    method: options.method ?? 'GET',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    cache: 'no-store',
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  if (response.status === 401 && typeof window !== 'undefined') {
    const onAuthPage = ['/login', '/register', '/accept-invite'].some((p) =>
      window.location.pathname.startsWith(p),
    );
    if (!onAuthPage) {
      /**
       * Forget who we thought was signed in, BEFORE navigating.
       *
       * The session lives in an httpOnly cookie, but the app decides whether to
       * render a signed-in shell by reading `flowzen-user` out of localStorage.
       * Nothing cleared it here, so an expired cookie left the two disagreeing:
       * the layout kept rendering as signed in, `me()` failed into an empty
       * catch, and every request 401'd — which is what put a wall of 401s in
       * the console and made the app look signed in when it was not.
       *
       * The one client that did clear it was `lib/api.ts`, which nothing has
       * imported for a long time. This is the live one.
       */
      try {
        localStorage.removeItem('flowzen-user');
      } catch {
        // Private mode, or storage disabled. The redirect below still stands.
      }
      // With the page it came from, so signing in goes back there — a link
      // somebody was sent survives an expired session.
      window.location.href = loginHref();
      // Never settle. The page is navigating away, so resolving would render a
      // half-loaded screen and rejecting would surface "Authentication required"
      // as an unhandled rejection during a redirect that is working correctly.
      return new Promise<T>(() => {});
    }
  }

  const text = await response.text();
  const payload = parsePayload(response, text);

  if (!response.ok) {
    throw new ApiError(
      payload.error ?? 'Something went wrong',
      response.status,
      payload.fieldErrors ?? [],
      payload.data,
      payload.code,
      payload.detail,
    );
  }

  // A task changed: every screen showing one is told (lib/task-sync).
  if ((options.method ?? 'GET') !== 'GET' && endpoint.startsWith('/tasks')) announceTaskWrite();

  return (payload.data !== undefined ? payload.data : payload) as T;
}

/**
 * The requests a Zen card may send: task changes, proposal
 * flags, won and lost, and booking or moving an event. Nothing else — not a
 * delete, not a cost, not a document.
 */
const ZEN_ALLOWED: [ZenRequest['method'], RegExp][] = [
  // A new task, from a card of several (prepareTasks) — the New task form's own route.
  ['POST', /^\/tasks$/],
  ['PATCH', /^\/tasks\/[\w-]+$/],
  ['PATCH', /^\/tasks\/[\w-]+\/status$/],
  ['PATCH', /^\/proposals\/[\w-]+\/stage$/],
  ['POST', /^\/proposals\/[\w-]+\/(win|lose)$/],
  ['POST', /^\/calendar\/events$/],
  ['PATCH', /^\/calendar\/events\/[\w-]+$/],
];
export const zenRequestAllowed = (req: ZenRequest | null | undefined): boolean =>
  Boolean(req && ZEN_ALLOWED.some(([method, path]) => req.method === method && path.test(req.path)));

const get = <T>(e: string) => request<T>(e);
const post = <T>(e: string, body?: unknown) => request<T>(e, { method: 'POST', body });
const patch = <T>(e: string, body?: unknown) => request<T>(e, { method: 'PATCH', body });
const put = <T>(e: string, body?: unknown) => request<T>(e, { method: 'PUT', body });
const del = <T>(e: string, body?: unknown) => request<T>(e, { method: 'DELETE', body });

/**
 * Raw HTTP helpers — exported for pages calling endpoints not yet in the
 * typed `api` namespace (e.g. /brief/monday, /forecast/3-month, /allocations).
 */
export const apiGet = get;
export const apiPost = post;
export const apiPatch = patch;
/**
 * The whole envelope, not just `data`.
 *
 * A few endpoints answer with a `message` alongside the payload — "Invitation
 * emailed to …", or "the account is created, send them the link yourself".
 * Unwrapping to `data` throws that away.
 */
const full = async <T>(method: string, e: string, body?: unknown): Promise<T> => {
  const response = await fetch(`${API_URL}${e}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    cache: 'no-store',
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  const payload = parsePayload(response, text);
  if (!response.ok) {
    throw new ApiError(
      payload.error ?? 'Something went wrong',
      response.status,
      payload.fieldErrors ?? [],
      payload.data,
      payload.code,
      payload.detail,
    );
  }
  return payload as T;
};

/**
 * A file upload. The browser sets the multipart boundary itself, so no
 * Content-Type header here — one set by hand breaks the upload.
 */
async function uploadForm<T>(endpoint: string, form: FormData): Promise<T> {
  const response = await fetch(`${API_URL}${endpoint}`, { method: 'POST', credentials: 'include', cache: 'no-store', body: form });
  const text = await response.text();
  const payload = parsePayload(response, text);
  if (!response.ok) throw new ApiError(payload.error ?? 'Something went wrong', response.status, payload.fieldErrors ?? [], payload.data, payload.code, payload.detail);
  return payload as T;
}

const getFull = <T>(e: string) => full<T>('GET', e);
const postFull = <T>(e: string, body?: unknown) => full<T>('POST', e, body);
/**
 * A GET that keeps the envelope.
 *
 * The asset screens need `access` alongside `data`, and the default unwrap to
 * `payload.data` throws it away.
 */
const apiFull = <T>(method: string, e: string, body?: unknown) => full<T>(method, e, body);
const patchFull = <T>(e: string, body?: unknown) => full<T>('PATCH', e, body);

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * A LABEL, not a gate.
 *
 * The database stores a `RolePreset` — EMPLOYEE / BD / HEAD / ACCOUNTS /
 * MANAGEMENT — and the API sends this alongside it (api/utils/roles.ts) purely
 * so a screen can print "Admin" where the agency's own word would mean nothing
 * to the person reading it.
 *
 * It used to be a ladder, with a RANK table and an `atLeast()` that decided
 * what to show. Nothing scores people any more: the navigation, the quick-
 * create menu, the command palette and Settings' own edit rights all ask the
 * permission the API enforces. A rank could never express a sideways set —
 * BD sells and cannot see the work, HEAD runs the work and cannot see the
 * pipeline — so it kept offering people doors that were locked.
 */
/**
 * A task Zen has filled in, waiting for somebody to press Create.
 *
 * Two halves on purpose. `shows` is what the person reads before confirming;
 * `body` is what gets posted to `POST /tasks`, unchanged, the same call the
 * task modal makes. Zen never writes a row itself — that click is the write,
 * which is also the one thing an instruction hidden in a task note cannot get
 * past.
 */
export type TaskDraft = {
  body: {
    title: string;
    dueDate: string;
    workType: 'MONTH_CARD' | 'PROJECT' | 'INTERNAL';
    workId?: string;
    monthCardId?: string;
    retainerProjectId?: string;
    internalProjectId?: string;
    projectId?: string;
    assigneeId: string;
    priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
    notes?: string;
    /** Create refuses a copy that went up since this was drafted. */
    duplicateCheck?: boolean;
  };
  shows: {
    title: string;
    client: string | null;
    belongsTo: string;
    assignedTo: string;
    due: string;
    priority: string;
    /** "Social Media" — Zen asks for it, as every task form does. */
    typeOfWork?: string;
    notes: string | null;
  };
  /** The same task, already on the board and still open. */
  duplicateOf?: { title: string; due: string; people: string; status: string };
};

/**
 * A job Zen has prepared (Zen Plan 4) — the same shape the server's
 * `services/zenJobs.ts` builds. Every step holds the exact request for an
 * endpoint that already exists; the panel sends it, on your own session, only
 * when you press that step. Money documents are forms that open filled in.
 */
export type ZenRequest = { method: 'POST' | 'PATCH'; path: string; body?: Record<string, unknown> };
export type ZenItem = {
  label: string;
  detail?: string;
  request?: ZenRequest;
  options?: { label: string; request: ZenRequest | null }[];
  choice?: number;
};
export type ZenForm = {
  name: 'proposalProforma' | 'monthProforma' | 'monthInvoice' | 'retainer' | 'project';
  path: string;
  values: Record<string, unknown>;
};
export type ZenStep =
  | { kind: 'post'; label: string; detail?: string; items: ZenItem[]; after?: number[]; doneText?: string }
  | { kind: 'form'; label: string; detail?: string; form: ZenForm; after?: number[] }
  | { kind: 'link'; label: string; detail?: string; href: string }
  | { kind: 'note'; label: string; detail?: string };
export type ZenCard =
  | { type: 'plan'; title: string; summary?: string[]; warnings?: string[]; notes?: string[]; link?: string; steps: ZenStep[] }
  | {
      type: 'message';
      title: string;
      to: { name: string; role: string; phone: string | null; email: string | null } | null;
      subject: string;
      text: string;
      whatsapp: string;
      mailto: string;
      note?: string;
      link?: string;
    };
/** What was recorded for a step once it was carried out, keyed "card.step". */
export type ZenStepsDone = Record<string, { at?: string; result?: string | null }>;

export type Role = 'SUPER_ADMIN' | 'ADMIN' | 'MANAGER' | 'SALES' | 'MEMBER';

export type CompanyStatus =
  | 'PROSPECT'
  | 'ACTIVE'
  | 'ONHOLD'
  | 'PROJECT_COMPLETED'
  | 'CHURNED';

export type StageKind = 'OPEN' | 'WON' | 'LOST';

export interface OrgConfig {
  organization: {
    // Everybody: enough to render a date and an amount.
    id: string;
    name: string;
    currency: string;
    timezone: string;
    locale: string;
    dateFormat: string;
    fiscalYearStart: number;
    /** §14, and what the board's column headers print. WON is always 100. */
    stageProbabilities?: Record<string, number>;
    /** Days since the last touch before a deal, or an active lead, counts as going stale. */
    dealStaleDays?: number;
    outreachStaleDays?: number;
    /**
     * Whether an AI key is on file — never the key itself.
     *
     * The Settings screen needs to know if one is set so it can say so and
     * offer to replace it. It does not need the key, and sending it would put
     * a live API key in every signed-in browser.
     *
     * The provider, model and address are not secrets and Settings has to show
     * them, so those do come back.
     */
    aiConfigured?: boolean;
    aiProvider?: string;
    aiModel?: string;
    aiBaseUrl?: string | null;
    /** Zen questions per person per month (Management is never held to it); null: no limit. */
    zenMonthlyQuestionLimit?: number | null;
    /** US dollars per million tokens, for Settings → Usage → AI's cost estimate; null: no estimate. */
    aiPriceInputPerMillion?: number | null;
    aiPriceOutputPerMillion?: number | null;
    /** §14's working calendar. setup.admin only. */
    workingHoursStart?: string;
    workingHoursEnd?: string;
    workingDays?: number[];
    holidays?: string[];
    /** Settings → Integrations (setup.admin): the server has Google keys, and the switch. */
    googleCalendarConfigured?: boolean;
    googleCalendarEnabled?: boolean;
    /** …and phone notifications: the server has VAPID keys, and the switch. */
    pushConfigured?: boolean;
    pushEnabled?: boolean;
    /**
     * The departments a person can belong to.
     *
     * Sent to everyone, because the member list groups by department and the
     * edit form offers them — any screen showing a team needs the list, not
     * just the one that edits it.
     */
    departments?: string[];
    // setup.admin only — absent for everyone else. The organisation's own
    // paperwork is not everybody's to read; see the route for the whole story.
    documentPrefix?: string;
    state?: string | null;
    gstNumber?: string | null;
    website?: string | null;
    phone?: string | null;
    address?: string | null;
    mailFromName?: string | null;
    mailFromEmail?: string | null;
    mailReplyTo?: string | null;
    allowPasswordLogin?: boolean;
    /** The first part of every asset tag — EL in EL/CAM/001. */
    assetTagPrefix?: string;
    /** Settings → Money (Subscriptions): rupees per dollar for estimates, and the upload space in MB. setup.admin only. */
    usdInrRate?: number | null;
    uploadQuotaMb?: number;
  };
  /**
   * Whether this organisation can send email at all.
   *
   * A boolean rather than the settings themselves, because this payload goes to
   * every signed-in person and a Member has no reason to learn the mail server.
   * It is all a screen needs to choose between "emailed" and "copy this link".
   */
  /** setup.admin only. */
  mailConfigured?: boolean;
  modules: Record<string, boolean>;
  stages: Stage[];
  lostReasons: { id: string; name: string }[];
  sources: { id: string; name: string }[];
  services: { id: string; name: string; defaultRate: string | null; unit: string | null }[];
  /** `permissions` is the real, granular gate (work.own/company.write/etc). `role` is a coarser mapping onto the legacy Role ladder for screens that only need a threshold check. */
  me: {
    userId: string;
    preset?: string;
    permissions?: string[];
    /** The departments they head — My Department's switcher. */
    headOf?: { id: string; name: string }[];
  };
  documentSettings?: DocumentSettings;
}

/** What a proforma or invoice PDF puts on itself — the letterhead a business actually has, not fixed values baked into a template. */
/** One thing the seller block still needs, and which Settings tab owns it. */
export interface SellerGap {
  key: string;
  label: string;
  where: string;
  /** `required` blocks a tax invoice from printing at all. */
  severity: 'required' | 'recommended';
}

export interface DocumentSettings {
  /** Worked out server-side by the same rule the PDF renderer applies. */
  gaps: SellerGap[];
  contactEmail: string | null;
  gstStateCode: string | null;
  /** CR-02 §2 — the seller block, entered once and printed on every document. */
  legalName: string | null;
  address: string | null;
  stateName: string | null;
  gstNumber: string | null;
  pan: string | null;
  declarationText: string | null;
  /** A data URI, or null. Large enough that no screen should render it in a list. */
  signatureImage: string | null;
  /** The HSN/SAC codes this business bills under, offered on every line item. */
  sacCodes: string[];
  /** Whether documents print "For <legal name> / Authorised Signatory" at the foot. */
  showSignatureBlock: boolean;
  defaultPaymentTerms: string;
  defaultProformaValidityDays: number;
  defaultTermsAndConditions: string[];
  bankAccountHolderName: string | null;
  bankName: string | null;
  bankBranch: string | null;
  bankAccountNumber: string | null;
  bankIfscCode: string | null;
}

/**
 * One row of a proforma or invoice items table (CR-02 §5).
 *
 * `serialNo` and `amount` are absent on the way OUT to the server: the
 * position in the array is the serial number, and the amount is units x unit
 * cost. Sending either would let a document disagree with its own columns.
 */
export interface DocumentLineItemInput {
  particulars: string;
  units: number;
  unitCost: number;
  hsnSac?: string | null;
}

/** The same row as it comes back, with what the server worked out. */
export interface DocumentLineItem extends DocumentLineItemInput {
  id: string;
  serialNo: number;
  amount: number;
  gstRate: number;
}

/** CR-02 §4 — an open label/value pair, as many as the document needs. */
export interface DocumentCustomField {
  label: string;
  value: string;
}

/**
 * CR-02 §4. Its own field, defaulted from the buyer and always editable —
 * this, not the buyer's GSTIN, is what decides CGST+SGST against IGST.
 */
export interface PlaceOfSupply {
  state?: string | null;
  code?: string | null;
}

/**
 * What the send form opens with (CR-02 §10).
 *
 * The subject and the note are drafts, not a message already on its way:
 * an email to a client gets read by a person before it is sent.
 */
/**
 * A named piece of work inside a retainer — a campaign, a film, an always-on
 * stream. Carries no money on purpose: the retainer is billed monthly through
 * its month cards, so a value here would be the same work counted twice.
 */
export interface RetainerProject {
  id: string;
  name: string;
  /** Both nullable. A null end date is what ongoing means. */
  startDate: string | null;
  endDate: string | null;
  status: 'ACTIVE' | 'DONE';
  description: string | null;
  owner: { id: string; name: string; designation: string | null } | null;
  /**
   * The one every retainer has, and where its monthly work lands.
   *
   * A retainer task must name a project, so something has to catch the
   * template tasks the roll spawns on the 1st. Created with the retainer, and
   * refused when somebody tries to delete it.
   */
  isDefault?: boolean;
  _count?: { tasks: number };
  /**
   * How the work inside it is going. The list of projects is the way into a
   * retainer now rather than a caption above it, so a row has to say more than
   * its name. Cancelled tasks are excluded from every figure but `cancelled`,
   * and `donePercent` is null when there is nothing to be a share of.
   */
  taskCounts?: {
    total: number;
    done: number;
    open: number;
    late: number;
    cancelled: number;
    donePercent: number | null;
  };
  /** The months this project's tasks actually land in, oldest first. */
  months?: string[];
}

export interface DocumentEmailDefaults {
  number: string;
  subject: string;
  message: string;
  /** Everyone on the company record with an email, payer first. */
  recipients: { name: string; email: string; role: string }[];
  to: string | null;
}

/**
 * Whether a message left the building.
 *
 * Attached to every response that tries to send one. `emailed: false` is not an
 * error — the account was still created, the token is still valid — so screens
 * show the link instead of an alarm.
 */
export interface Delivery {
  emailed: boolean;
  emailFailure?: 'NOT_CONFIGURED' | 'NO_RECIPIENT' | 'SEND_FAILED';
}

/** Admin only. The password is never sent — `hasPassword` is all a form needs. */
export interface MailSettings {
  smtpHost: string | null;
  smtpPort: number | null;
  smtpUser: string | null;
  mailFromName: string | null;
  mailFromEmail: string | null;
  mailReplyTo: string | null;
  hasPassword: boolean;
  configured: boolean;
  /**
   * Whose mailbox it is going out from. `ENV_SMTP` means the deployment's own
   * account is being used because this organisation has not set one up — which
   * is fine, and is exactly the thing an admin cannot otherwise discover from an
   * empty form marked "On".
   */
  via: 'ORG_SMTP' | 'ENV_SMTP' | null;
  /** The full `Name <address>` it sends as. */
  from: string | null;
}

export interface StageFieldDef {
  id?: string;
  required?: boolean;
  isRequired?: boolean;
  position?: number;
  field: { id: string; key: string; label: string; type: string; options?: unknown };
}

export interface Stage {
  id: string;
  name: string;
  kind: StageKind;
  position: number;
  probability: string;
  rottingDays: number | null;
  requiresForecast: boolean;
  fields?: StageFieldDef[];
}

/**
 * A named piece of the studio's own work.
 *
 * It groups internal tasks and nothing else — no client, no value, no invoice.
 * Deliberately: there is no cost column pointing at one, so it cannot turn into
 * something that gets billed.
 */
export interface InternalProject {
  id: string;
  name: string;
  description: string | null;
  owner: { id: string; name: string } | null;
  status: 'ACTIVE' | 'DONE';
  /** Optional calendar days, as ISO timestamps at midnight UTC. */
  startDate?: string | null;
  targetDate?: string | null;
  /** The owning department, if one was chosen. */
  department?: { id: string; name: string } | null;
  taskCounts: { total: number; done: number; open: number; late: number };
  /** How its work is going — see services/internalWork.ts on the API. */
  progress: InternalProjectProgress;
}

export type InternalProjectProgress = {
  /** DONE out of all non-cancelled tasks; null with no tasks at all. */
  percentDone: number | null;
  total: number;
  done: number;
  open: number;
  overdue: number;
  nextDue: { id: string; title: string; dueDate: string } | null;
  /** Everyone with open tasks in it, by name, with their open counts. */
  people: { id: string; name: string; open: number }[];
  /** Days to the target date; negative once passed; null with no target. */
  daysLeft: number | null;
  /** Running, past its target, with work still open. */
  pastTarget: boolean;
};

/** What a new or edited internal project sends. Dates are "YYYY-MM-DD", or null to clear. */
export type InternalProjectBody = {
  name: string;
  description?: string | null;
  ownerId?: string | null;
  departmentId?: string | null;
  startDate?: string | null;
  targetDate?: string | null;
};

export interface Company {
  id: string;
  name: string;
  status: CompanyStatus;
  statusMeaning: { label: string; nextAction: string };
  email: string | null;
  phone: string | null;
  linkedinUrl?: string | null;
  twitterUrl?: string | null;
  instagramUrl?: string | null;
  state: string | null;
  industry?: string | null;
  website?: string | null;
  companySize?: string | null;
  gstNumber?: string | null;
  address?: string | null;
  city?: string | null;
  zip?: string | null;
  country?: string | null;
  ownerId?: string | null;
  billingAddress?: string | null;
  /** Only fires while the company has no OPEN deal — the deal's own date wins. */
  followUpDate?: string | null;
  owner: { id: string; name: string; avatar: string | null } | null;
  source: { id: string; name: string } | null;
  _count?: { deals: number; engagements: number; projects: number };
}

/**
 * What the client record already knows, in sentences.
 *
 * Not a score: a ten-minute task and a two-day task count the same, so the
 * output has to read as directional. `proxy` marks the sentences resting on a
 * stand-in rather than a measurement, and the interface says so out loud (§7.2).
 */
export interface Observation {
  kind: 'NEVER_SPOKEN' | 'SILENCE' | 'THEY_ARE_WAITING' | 'PAYS_LATE' | 'WORK_GREW';
  text: string;
  proxy?: boolean;
  tone: 'note' | 'warn';
}

/** What an import did, row by row. A file is never all-or-nothing (§4.4). */
export interface ImportResult {
  dryRun: boolean;
  total: number;
  created: number;
  wouldCreate: number;
  skipped: number;
  invalid: number;
  results: {
    /** The number the person sees in their spreadsheet — the header is row 1. */
    row: number;
    name: string;
    action: 'CREATED' | 'SKIPPED' | 'WOULD_CREATE' | 'INVALID';
    reason?: string;
    companyId?: string;
    matches?: { id: string; name: string; reason: string }[];
  }[];
}

/**
 * What a salesperson has to do today, and what the pipeline is worth.
 *
 * `mine` is addressed to one person; `pipeline` and `month` are the whole
 * organisation's. Every figure is computed on the server — a page that adds up
 * its own totals is a second opinion about money.
 */
export interface CrmDashboard {
  mine: {
    followUpsDue: {
      id: string;
      title: string | null;
      company: { id: string; name: string };
      followUpDate: string;
    }[];
    companyFollowUpsDue: {
      id: string;
      name: string;
      followUpDate: string;
      status: CompanyStatus;
    }[];
    rotting: {
      id: string;
      title: string | null;
      company: { id: string; name: string };
      stage: string;
      daysInStage: number;
      blockedOn: string | null;
    }[];
    quotesAwaitingReply: {
      id: string;
      number: string;
      company: { id: string; name: string };
      total: string;
      daysWaiting: number | null;
    }[];
    quotesExpired: {
      id: string;
      number: string;
      validUntil: string | null;
      company: { id: string; name: string };
    }[];
    /** Sentences the record can say about their own clients, without being asked. */
    worthKnowing: { company: { id: string; name: string }; observations: Observation[] }[];
    openDeals: number;
  };
  pipeline: {
    byStage: { id: string; name: string; count: number; total: string; weighted: string }[];
    openCount: number;
    openValue: string;
    /** Each stage's total times its own probability — not money about to arrive. */
    weightedValue: string;
  };
  month: { won: number; wonValue: string; lost: number };
  clients: Partial<Record<CompanyStatus, number>>;
}


export type UserStatus = 'ACTIVE' | 'PENDING' | 'INACTIVE';

/** How an account can be signed into. An ACTIVE one must always have at least one. */
export interface SignIn {
  password: boolean;
  google: boolean;
  provider: string;
}

export interface MemberProject {
  id: string;
  name: string;
  status: string;
  dueDate: string | null;
  company: { id?: string; name: string } | null;
  isLead?: boolean;
}

export interface MemberTask {
  id: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string | null;
  dueTime?: string | null;
  taskType?: string | null;
  project: { id: string; name: string; company: { id?: string; name: string } | null } | null;
}

export interface MemberTaskStats {
  total: number;
  open: number;
  inProgress: number;
  inReview: number;
  completed: number;
  overdue: number;
}

/**
 * A person, as `GET /users` describes them.
 *
 * The shape depends on WHO IS ASKING. Manager and above get the full record;
 * below that this is a picker — name, face, job title, whether the account is
 * live — and everything marked optional here simply does not arrive.
 *
 * Optional rather than a second type, because one endpoint answers both and a
 * type that promises `email` to a Member would be describing a field that is not
 * on the wire. If you read one of these on a screen that is not gated to Manager,
 * expect `undefined`.
 */
export interface Member {
  id: string;
  name: string;
  avatar: string | null;
  designation: string | null;
  status: UserStatus;
  department?: { id: string; name: string } | null;
  /** The other departments they also work in (Departments Plan 5). */
  alsoIn?: { id: string; name: string }[];

  // ── Manager and above only ────────────────────────────────────────────────
  email?: string;
  phone?: string | null;
  role?: Role;
  joiningDate?: string;
  projects?: MemberProject[];
  activeProjectsCount?: number;
  tasks?: MemberTask[];
  taskStats?: MemberTaskStats;
  signIn?: SignIn;
  /** A PENDING account whose link has lapsed needs resending, not chasing. */
  inviteExpired?: boolean;
}

/**
 * A Member seen from a screen that is gated to Manager and above.
 *
 * Same endpoint, fuller answer. Naming it says WHY the optional fields can be
 * relied on here — the page cannot be reached without the rank that makes the
 * server send them — instead of scattering non-null assertions and hoping the
 * gate never moves.
 */
export type FullMember = Member &
  Required<Pick<Member, 'email' | 'role' | 'joiningDate' | 'signIn' | 'inviteExpired'>>;

export interface Profile {
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  designation: string | null;
  /** The team they sit in. Read-only here — an admin sets it. */
  dept: string | null;
  /** What the app lets them do — EMPLOYEE / HEAD / BD / ACCOUNTS / MANAGEMENT. */
  preset: string | null;
  phone: string | null;
  joiningDate: string;
  role: Role;
  organization: { id: string; name: string; allowPasswordLogin: boolean };
  signIn: SignIn;
}

/** When a retainer's months are billed. */
export type RetainerBilling = 'IN_ADVANCE' | 'IN_ARREARS';

/**
 * Where a retainer month's billing has got to, and so what comes next.
 *
 * PROFORMA nothing asked for yet · INVOICE proforma out, tax invoice next ·
 * PAYMENT invoiced, waiting for the money · DONE paid · NOT_YET billed after
 * the month and the month is still running.
 */
/** NO_FEE: the month carries no fee (work before a retainer starts), so there is nothing to bill. */
export type BillingStep = 'PROFORMA' | 'INVOICE' | 'PAYMENT' | 'DONE' | 'NOT_YET' | 'NO_FEE';

export interface BillingProforma {
  id: string;
  number: string;
  status: 'UNPAID' | 'PAID' | 'EXPIRED' | 'CANCELLED';
  /** Before GST. */
  amount: number;
  /** With GST. */
  total: number;
  /** The GST alone — total less amount less the round-off. */
  gst?: number;
  raisedAt: string;
  validTill: string;
}

export interface BillingInvoice {
  id: string;
  number: string;
  status: string;
  amount: number;
  /** The GST inside `amount`, when it was recorded. */
  gstAmount?: number | null;
  raisedAt?: string;
  dueAt: string;
  /** Received so far. */
  paid: number;
}

export interface RetainerBillingRow {
  monthCardId: string;
  month: string;
  /** Before the month asked for — still owed. */
  earlier: boolean;
  /** A month that has not started yet, billed early (from the 25th). */
  ahead?: boolean;
  retainerId: string;
  retainerStopped: boolean;
  companyId: string;
  companyName: string;
  billing: RetainerBilling;
  fee: number;
  gstPercent: number | null;
  proforma: BillingProforma | null;
  invoice: BillingInvoice | null;
  step: BillingStep;
}

/** Next month's in-advance retainer whose proforma can go out early (from the 25th). */
export interface EarlyProforma {
  retainerId: string;
  /** "2026-12" */
  month: string;
  companyId: string;
  companyName: string;
  fee: number;
  gstPercent: number | null;
}

export interface RetainerBillingResponse {
  success: boolean;
  month: string;
  thisMonth: string;
  rows: RetainerBillingRow[];
  /** From the 25th: next month's in-advance retainers with no proforma yet. */
  canRaiseEarly?: EarlyProforma[];
  summary: {
    toRaise: number;
    awaitingInvoice: number;
    awaitingPayment: number;
    done: number;
    notYet: number;
    /** Left to pay on invoices raised — GST included. */
    owedOnInvoices: number;
    /** Fees for months not invoiced yet — before GST. Never added to the above. */
    feesNotInvoiced: number;
  };
}

/**
 * One line of the activity log, already put into words by the server
 * (services/activityLog.ts): "{actor} {action} {subject}", then what changed.
 */
export interface AuditEntry {
  id: string;
  at: string;
  actor: { id: string; name: string } | null;
  /** Who to name when no signed-in person did it. */
  nobody: 'Flowzen' | 'Someone';
  area: string;
  action: string;
  /** "via API: n8n" when it was done through an API key. */
  via?: string | null;
  subject: { label: string; context: string | null; href: string | null; gone: boolean } | null;
  detail: string[];
  entityType: string;
  verb: string;
}

export interface AuditPage {
  success: boolean;
  entries: AuditEntry[];
  total: number;
  page: number;
  pages: number;
  people: { id: string; name: string; active: boolean }[];
  areas: { key: string; label: string }[];
}

export interface AuditFilters {
  page?: number;
  limit?: number;
  /** A person's id, or `system`. */
  actor?: string;
  area?: string;
  /** YYYY-MM-DD, in the organisation's own days. */
  from?: string;
  to?: string;
  q?: string;
}

/**
 * What a PM report covers.
 *
 * The page's 7D/30D/90D/YTD/All selector sends `?range=`, and the server echoes
 * back what it resolved to. Only THROUGHPUT moves with it — what was finished,
 * how fast, and whether that is speeding up. Current state (overdue, open,
 * health) is "right now" whatever the selector says, which is why the page has
 * to label the two differently instead of implying everything is windowed.
 */
export interface ReportWindow {
  range: '7d' | '30d' | '90d' | 'ytd' | 'all';
  label: string;
  since: string | null;
}

export interface PmSummaryData {
  window: ReportWindow;
  summary: {
    totalProjects: number;
    activeProjects: number;
    totalTasks: number;
    completedTasks: number;
    /** Finished INSIDE the window. `completedTasks` is all time. */
    completedInRange: number;
    openTasks: number;
    overdueTasks: number;
    /**
    * `null` when there is nothing to measure it from.
    *
    * The API used to answer 95 and 2.5 in that case — invented numbers, printed
    * as headline KPIs, indistinguishable from real ones. The sample sizes beside
    * them say how many completions each figure rests on.
    */
    onTimeDeliveryRate: number | null;
    avgTurnaroundDays: number | null;
    onTimeSampleSize: number;
    turnaroundSampleSize: number;
    /** `null` for "All time" — there is no previous period to compare against. */
    velocityDeltaPercent: number | null;
    overduePressureRate: number;
    activeTeamMembers: number;
  };
  projectHealth: {
    onTrack: number;
    atRisk: number;
    delayed: number;
    onHold: number;
    completed: number;
  };
  statusFunnel: {
    todo: number;
    inProgress: number;
    inReview: number;
    blocked: number;
    onHold: number;
    done: number;
  };
  blockerRadar: {
    inReviewCount: number;
    blockedCount: number;
  };
}

export interface PmProjectReport {
  id: string;
  name: string;
  status: string;
  health: 'ON_TRACK' | 'AT_RISK' | 'DELAYED' | 'ON_HOLD' | 'COMPLETED';
  priority: string;
  type: string | null;
  company: { id: string; name: string };
  lead: { id: string; name: string; avatar: string | null } | null;
  startDate: string | null;
  dueDate: string | null;
  isOverdue: boolean;
  progressPercent: number;
  taskStats: {
    total: number;
    completed: number;
    inProgress: number;
    inReview: number;
    open: number;
    overdue: number;
  };
}

export interface PmTaskTypeItem {
  type: string;
  total: number;
  completed: number;
  inProgress: number;
  overdue: number;
  completionRate: number;
  avgDaysToComplete: number | null;
  completedSampleSize: number;
}

export interface PmDepartmentItem {
  id: string;
  name: string;
  totalTasks: number;
  completedTasks: number;
  openTasks: number;
  overdueTasks: number;
  completionRate: number;
}

export interface PmTaskTypesData {
  window?: ReportWindow;
  taskTypes: PmTaskTypeItem[];
  departments: PmDepartmentItem[];
}

export interface AppNotification {
  id: string;
  type: string;
  title: string;
  message: string;
  /** The rule's own severity (HIGH/MED/LOW) — the backend has always sent this, nothing read it. */
  severity: 'HIGH' | 'MED' | 'LOW';
  /**
   * What corner of the business this is about — "Money", "Tasks", "Pipeline".
   * Derived from the same entity type that decides `link`, so the label and
   * the destination cannot drift apart.
   */
  source: string;
  link: string | null;
  read: boolean;
  createdAt: string;
}

// ── The API ──────────────────────────────────────────────────────────────────

/**
 * What the duplicate rule decided (§3.12).
 *
 * `BLOCK` is an exact email or phone — the same company, typed twice, and there
 * is no arguing with it. `WARN` is a similar NAME, which really can be two
 * customers ("Sharma Traders" and "Sharma Trading"), so the server sets
 * `canForce` and expects the interface to offer a way through. A screen that
 * only shows the sentence and no way past it is a screen people route around by
 * misspelling the name on purpose.
 */
export type DuplicateMatch = {
  id: string;
  name: string;
  reason: 'email' | 'phone' | 'name';
  matchedOn: string;
};

export type DuplicateVerdict = {
  action: 'CREATE' | 'BLOCK' | 'WARN';
  matches?: DuplicateMatch[];
  canForce?: boolean;
};


// ── The equipment register ───────────────────────────────────────────────────

/**
 * What the caller may do, as the SERVER sees it.
 *
 * `canSeeFigures` is not a styling hint — it is the reason a price is or is not
 * in the payload at all. A screen that reads it is describing what it received,
 * not deciding what to hide.
 */
export type AssetAccess = { canManage: boolean; canSeeFigures: boolean };

export interface AssetListItem {
  id: string;
  tag: string;
  name: string;
  category: string;
  make: string | null;
  model: string | null;
  serialNumber: string | null;
  status: string;
  condition: string;
  bookable: boolean;
  purchasedAt: string;
  vendor: string | null;
  invoiceNumber: string | null;
  usefulLifeMonths: number;
  warrantyUntil: string | null;
  insuredUntil: string | null;
  billUrl: string | null;
  photoUrl: string | null;
  notes: string | null;
  disposedAt: string | null;
  disposalNote: string | null;
  currentHolderId: string | null;
  currentHolder: { id: string; name: string; active: boolean } | null;
  fullyDepreciated: boolean;
  /** Only for a caller with money.figures — otherwise the key is absent. */
  costId?: string | null;
  purchasePrice?: number;
  salvageValue?: number;
  disposalValue?: number | null;
  bookValue?: number;
  monthlyDepreciation?: number;
  /** Present on rows that are out — carried from the open movement. */
  dueAt?: string | null;
  purpose?: string | null;
  overdue?: boolean;
}

export interface AssetMovementRow {
  id: string;
  kind: 'CUSTODY' | 'BOOKING';
  outAt: string;
  dueAt: string | null;
  returnedAt: string | null;
  conditionOut: string;
  conditionIn: string | null;
  purpose: string | null;
  notes: string | null;
  asset: { id: string; tag: string; name: string; category: string };
  user: { id: string; name: string; active?: boolean };
  issuedBy: { id: string; name: string };
  receivedBy?: { id: string; name: string } | null;
  project?: { id: string; name: string } | null;
  overdue?: boolean;
  daysOverdue?: number;
}

export interface AssetMaintenanceRow {
  id: string;
  kind: 'SERVICE' | 'REPAIR' | 'AMC';
  vendor: string | null;
  amount?: number | null;
  sentAt: string;
  returnedAt: string | null;
  notes: string | null;
  createdBy: { id: string; name: string };
}

export interface AssetDetail extends AssetListItem {
  openMovement: (AssetMovementRow & { daysOverdue: number }) | null;
  movements: AssetMovementRow[];
  maintenance: AssetMaintenanceRow[];
  /** Shoots it is planned for, coming up. A plan, not a checkout. */
  reservations?: AssetReservationRow[];
}

export interface AssetReservationRow {
  id: string;
  eventId: string;
  title: string;
  kind: CalendarEventKind;
  startsAt: string;
  endsAt: string;
  /** "Fri 9 Oct 10:00–14:00" on the studio's clock. */
  when: string;
  people: { id: string; name: string }[];
}

export interface AssetSummary {
  total: number;
  byStatus: Record<string, number>;
  byCategory: Record<string, number>;
  outNow: number;
  overdue: number;
  inRepair: number;
  dueForReplacement: number;
  totalPurchaseValue?: number;
  totalBookValue?: number;
}

export interface AssetRegister {
  fy: string;
  from: string;
  to: string;
  rows: {
    id: string;
    tag: string;
    name: string;
    category: string;
    purchasedAt: string;
    purchasePrice: number;
    status: string;
    openingWdv: number;
    depreciationForYear: number;
    closingWdv: number;
  }[];
  totals: {
    purchasePrice: number;
    openingWdv: number;
    depreciationForYear: number;
    closingWdv: number;
  };
}

/** One line of "what I'm holding". */
export interface HeldAsset {
  id: string;
  tag: string;
  name: string;
  category: string;
  status: string;
  condition: string;
  heldSince: string | null;
  kind: 'CUSTODY' | 'BOOKING' | null;
  dueAt: string | null;
  purpose: string | null;
  overdue: boolean;
  purchasePrice?: number;
  bookValue?: number;
}

export interface ProjectProfitRow {
  id: string;
  name: string;
  status: string;
  company: { id: string; name: string };
  owner: { id: string; name: string } | null;
  endDate: string;
  percentComplete: number;
  percentCompleteBasis: 'milestones' | 'calendar';
  revenue: number;
  directCost: number;
  peopleCost: number;
  actualCost: number;
  profit: number;
  marginPercent: number | null;
  estimatedCost: number | null;
  costVariance: number | null;
  costVariancePercent: number | null;
  costRisk: {
    projectedCost: number | null;
    projectedProfit: number | null;
    level: 'OK' | 'WATCH' | 'OVER' | 'LOSS';
    reason: string | null;
  };
}

export interface ProjectProfitTotals {
  count: number;
  revenue: number;
  directCost: number;
  peopleCost: number;
  profit: number;
  marginPercent: number | null;
}

export const api = {
  auth: {
    login: (email: string, password: string) =>
      post<{ user: unknown }>('/auth/login', { email, password }),
    /** Accepting only ACTIVATES the account — the invitation created it (§3.12). */
    acceptInvite: (body: { token: string; password?: string; googleId?: string; googleEmail?: string }) =>
      post<{ user: unknown }>('/auth/accept-invite', body),
    resetPassword: (token: string, password: string) =>
      post<{ user: unknown }>('/auth/reset-password', { token, password }),
    logout: () => post('/auth/logout'),
    me: () => get<{ user: unknown }>('/auth/me'),
  },

  assistant: {
    /** What this organisation's key can actually call — so Settings offers a list, not a guess. */
    models: () => get<{ success: boolean; models: string[] }>('/assistant/models'),
    /**
     * Which providers exist, with each one's defaults.
     *
     * Fetched rather than written into the page so Settings and the server
     * cannot disagree about the list — adding an adapter should not mean
     * editing a dropdown here as well.
     */
    providers: () =>
      get<{
        success: boolean;
        providers: {
          id: string;
          label: string;
          defaultModel: string;
          defaultBaseUrl: string;
          needsBaseUrl: boolean;
        }[];
      }>('/assistant/providers'),
    /**
     * Every conversation this person has had with Zen, newest first.
     *
     * Per person on the server — a thread belongs to whoever had it, and an id
     * from somebody else reads as not found rather than as a refusal.
     */
    threads: () =>
      get<{ success: boolean; threads: { id: string; title: string | null; updatedAt: string; _count: { messages: number } }[] }>(
        '/assistant/threads',
      ),
    thread: (id: string) =>
      get<{ success: boolean; thread: { id: string; title: string | null; messages: any[] } }>(`/assistant/threads/${id}`),
    removeThread: (id: string) => del(`/assistant/threads/${id}`),
    /** Marks a draft as acted on, so reopening does not offer to create it twice. */
    markActed: (messageId: string, taskId?: string) =>
      post(`/assistant/messages/${messageId}/acted`, taskId ? { taskId } : {}),
    /** Records one step of a prepared job as carried out, with what came back. */
    markStep: (messageId: string, step: string, result: string) =>
      post(`/assistant/messages/${messageId}/acted`, { step, result }),
    /**
     * Sends one step's request — a card's change — on your own session.
     *
     * Only the endpoints a prepared job may use get through, so a stored card
     * can never be turned into a request to anything else.
     */
    sendStep: (req: ZenRequest) => {
      if (!zenRequestAllowed(req)) return Promise.reject(new ApiError('Zen cannot make that change.', 400));
      return req.method === 'PATCH' ? patch(req.path, req.body ?? {}) : post(req.path, req.body ?? {});
    },
    /** What Zen has learned about how you work — readable, and deletable. */
    memory: () =>
      get<{ success: boolean; memories: { id: string; text: string; createdAt: string }[] }>('/assistant/memory'),
    forget: (id: string) => del(`/assistant/memory/${id}`),

    /** Asks about the month's money. The key lives on the server; this never sees it. */
    ask: (question: string, month?: string) =>
      post<{ success: boolean; answer: string; model: string; month: string }>('/assistant/ask', {
        question,
        ...(month ? { month } : {}),
      }),
    /**
     * The same question, answered as it is written.
     *
     * Not `post`, because that reads the whole body before returning — which
     * is the thing streaming exists to avoid. `onPiece` is called with each
     * fragment as it lands; the promise settles when the answer is finished.
     */
    askStreaming: async (
      question: string,
      opts: {
        history?: { from: 'you' | 'assistant'; text: string }[];
        month?: string;
        signal?: AbortSignal;
        /** The thread to continue. Omitted starts a new one. */
        conversationId?: string;
        /**
         * Where the asker is standing — ids and a route, never the page's own
         * data. Zen resolves them with its own tools, so a screen cannot hand
         * it something the person was not allowed to read.
         */
        page?: Record<string, string | undefined>;
        /** "Think harder": the same question again, one effort level up. */
        harder?: boolean;
        /** The thread this landed in, sent before the first token. */
        onThread?: (conversationId: string) => void;
        /** The stored message id, once the exchange is saved. */
        onSaved?: (messageId: string) => void;
        onPiece: (text: string) => void;
        /** A muted line under the answer — it hit the length ceiling and was cut short. */
        onNote?: (text: string) => void;
        /** Everything said so far is replaced by this — Zen declined the question. */
        onReplace?: (text: string) => void;
        /** What Zen went to look at, so the wait has a reason on screen. */
        onTool?: (name: string) => void;
        /**
         * A task Zen has filled in for you to check.
         *
         * Nothing has been created at this point. The row appears when the
         * panel posts `draft.body` to `POST /tasks` — the same call the task
         * modal makes, under the same session — which is why Zen can never put
         * work on the board that you did not look at first.
         */
        onDraft?: (draft: TaskDraft) => void;
        /** A prepared job — a plan of steps, or a message to send yourself. Nothing has happened yet. */
        onCard?: (card: ZenCard) => void;
      },
    ): Promise<void> => {
      const res = await fetch(`${API_URL}/assistant/stream`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        signal: opts.signal,
        body: JSON.stringify({
          question,
          ...(opts.history ? { history: opts.history } : {}),
          ...(opts.month ? { month: opts.month } : {}),
          ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
          ...(opts.page ? { page: opts.page } : {}),
          ...(opts.harder ? { harder: true } : {}),
        }),
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `Zen could not answer (${res.status}).`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let failure: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Events are separated by a blank line; a chunk can split one in half,
        // so whatever is left after the last separator waits for more.
        const events = buffer.split('\n\n');
        buffer = events.pop() ?? '';
        for (const block of events) {
          const nameLine = block.split('\n').find((l) => l.startsWith('event:'));
          const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
          if (!dataLine) continue;
          const name = nameLine?.slice(6).trim();
          let parsed: unknown;
          try {
            parsed = JSON.parse(dataLine.slice(5).trim());
          } catch {
            // A broken event is skipped, not the whole answer.
            continue;
          }
          const data = parsed as {
            text?: string;
            error?: string;
            name?: string;
            draft?: TaskDraft;
            card?: ZenCard;
            conversationId?: string;
            messageId?: string;
          };
          if (name === 'piece' && data.text) opts.onPiece(data.text);
          if (name === 'note' && data.text) opts.onNote?.(data.text);
          if (name === 'replace' && data.text) opts.onReplace?.(data.text);
          if (name === 'tool' && data.name) opts.onTool?.(data.name);
          if (name === 'draft' && data.draft) opts.onDraft?.(data.draft);
          if (name === 'card' && data.card) opts.onCard?.(data.card);
          // Sent before the first token, so the panel holds the thread even if
          // the answer then fails — the next question continues it rather than
          // opening another.
          if (name === 'thread' && data.conversationId) opts.onThread?.(data.conversationId);
          if (name === 'done' && data.messageId) opts.onSaved?.(data.messageId);
          if (name === 'error' && data.error) failure = data.error;
        }
      }
      if (failure) throw new Error(failure);
    },
  },
  config: {
    get: () => get<OrgConfig>('/config'),
    update: (data: Record<string, unknown>) => patch('/config', data),
    /** What a proforma PDF puts on itself — Terms & Conditions, bank details. */
    updateDocumentSettings: (data: Record<string, unknown>) =>
      patch<{ success: boolean; documentSettings: DocumentSettings }>('/config/document-settings', data),
    /**
     * Admin only, and separate from `get` on purpose — the mail server is
     * infrastructure, not a display setting, so it is not in the payload every
     * signed-in person receives.
     */
    mail: () => get<MailSettings>('/config/mail'),
    /**
     * Authenticates first, then sends a real message to you. "It says it worked"
     * and "something arrived" become the same claim.
     */
    testMail: (to?: string) => postFull<{ data: { to: string }; message?: string }>('/config/mail/test', { to }),
    auditLog: (filters: AuditFilters = {}) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== '') params.set(k, String(v));
      return get<AuditPage>(`/config/audit-log?${params}`);
    },
  },

  companies: {
    /** GET /companies returns `{success, companies, meta}` — no `.data` key, so this does NOT auto-unwrap. Read `.companies` off the result, not the result itself. */
    list: (params: Record<string, string> = {}) =>
      get<{ success: boolean; companies: Company[]; meta: unknown }>(`/companies?${new URLSearchParams(params)}`),
    get: (id: string) => get<Record<string, unknown>>(`/companies/${id}`),
    /** What is on a company — read before offering to remove it, so the dialog can say what each way out costs. */
    holdings: (id: string) =>
      get<{
        success: boolean;
        company: { id: string; name: string; status: string };
        holdings: {
          people: number;
          proposals: number;
          quoted: number;
          proformas: number;
          retainers: number;
          projects: number;
          invoices: number;
          paidInvoices: number;
          tasks: number;
          costs: number;
        };
      }>(`/companies/${id}/holdings`),
    /**
     * Destroy a company and everything on it. `setup.admin`, and the name has to
     * be typed — checked on the server, so this is a gate rather than a prompt.
     */
    deletePermanently: (id: string, confirmName: string) =>
      post<{ success: boolean; deleted: { name: string } & Record<string, number> }>(
        `/companies/${id}/delete-permanently`,
        { confirmName },
      ),
    /** Ask before creating, so the warning arrives while somebody is still typing. */
    checkDuplicate: (body: { name: string; email?: string; phone?: string }) =>
      post<DuplicateVerdict>('/companies/check-duplicate', body),
    /*
     * There is no `create` here.
     *
     * A company is an outreach lead that was promoted — `POST /outreach/:id/promote`
     * is what makes one, and it carries the lead's history with it. The form that
     * made a company out of nothing is gone, along with the Quick Create entry
     * that opened it: the same client could arrive two ways, one of them with no
     * record of who found them or what was said.
     *
     * The importer (`import`, below) is the exception, for a list that predates
     * Flowzen. `POST /companies` still exists on the server for it and for the
     * promote path to build on.
     */
    /**
     * A spreadsheet of companies (§4.4).
     *
     * `dryRun` runs every rule — duplicates included — and writes nothing, so the
     * preview shows exactly what the real import will do.
     */
    import: (body: { csv?: string; rows?: Record<string, unknown>[]; dryRun?: boolean; force?: boolean; ownerId?: string }) =>
      post<ImportResult>('/companies/import', body),
    /**
     * What the importer reads, from the importer itself.
     *
     * Fetched rather than written into the modal, because the modal's own
     * hand-written list had already drifted from the parser — it promised
     * columns that were never read and omitted one that was.
     */
    importRules: () =>
      get<{
        success: boolean;
        rules: { column: string; also: string[]; required: boolean; note: string }[];
      }>('/companies/import/rules'),
    /**
     * A starting file, with the rules as comment lines above the header.
     *
     * A plain URL rather than a fetch: the browser should save it, and the
     * session cookie goes with the request the same way it does for every other
     * call. `parseCsv` skips the leading `#` block, so this file imports its own
     * two example rows unchanged.
     */
    importTemplateUrl: () => `${API_URL}/companies/import/template`,
    update: (id: string, data: Partial<Company>) => patch<Company>(`/companies/${id}`, data),
    /**
     * Take a company off the books.
     *
     * Archives rather than deletes — §16, the row and its history stay and it
     * leaves the lists. Refused with `code: 'HAS_WORK'` when there is a
     * retainer, project, invoice, proforma or quoted proposal on it; the answer
     * then is to mark them a past client, which keeps all of it.
     */
    remove: (id: string) => del<{ success: boolean; archived: boolean }>(`/companies/${id}`),
    /** A past client, active again: Client if they have ever had work with us, otherwise Prospect. */
    reactivate: (id: string) =>
      post<{ success: boolean; status: 'CLIENT' | 'PROSPECT' }>(`/companies/${id}/reactivate`, {}),
    addContact: (companyId: string, data: any) => post(`/companies/${companyId}/people`, data),
    updateContact: (companyId: string, personId: string, data: any) =>
      patch(`/companies/${companyId}/people/${personId}`, data),
    /** Off the company's page — kept for the history and events that name them. */
    removeContact: (companyId: string, personId: string) =>
      del<{ success: boolean }>(`/companies/${companyId}/people/${personId}`),
  },

  outreach: {
    list: (params: Record<string, string> = {}) =>
      get<{
        success: boolean;
        entries: any[];
        /** Per status, following the search but NOT the status filter, so a chip says how many you would get by clicking it. */
        counts: { ALL: number; NOT_CONTACTED: number; FOLLOW_UP: number; MEETING: number; INTERESTED: number; DEAD: number; MISSING_NEXT_STEP?: number };
        /** `cold` follows no filter — how many cold names exist at all. `stale`: active leads past the threshold. */
        summary: { cold: number; stale?: number };
        staleDays?: number;
        meta: { total: number };
      }>(`/outreach?${new URLSearchParams(params)}`),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; entry: any }>('/outreach', body),
    /**
     * Take a lead off the list.
     *
     * Not the same as marking it Dead: Dead is the end of a conversation, this
     * is a row that should not have been there — typed twice, a typo, a bad
     * import line. Soft, so Settings → Trash puts it back. Refused once the
     * lead has been promoted, because it is that company's history.
     */
    remove: (id: string) => del<{ success: boolean }>(`/outreach/${id}`),
    /** What can be put back — the other half of `remove`. */
    trash: () => get<{ success: boolean; entries: any[] }>('/outreach/trash'),
    restore: (id: string) => post<{ success: boolean; entry: any }>(`/outreach/${id}/restore`, {}),
    /** Name, vertical, source, owner, and the contact details — any subset. Refused once the name has been promoted. */
    update: (id: string, body: Record<string, unknown>) =>
      patch<{ success: boolean; entry: any }>(`/outreach/${id}`, body),
    /**
     * Move a lead along, and write down what was said.
     *
     * FOLLOW_UP needs both a date and a note; MEETING needs the date and takes
     * the note as optional logistics. The server refuses the rest, so the form
     * asks for them rather than letting a callback exist with no date on it.
     *
     * This never creates a Company — that is `promote` below, a separate
     * deliberate step, and only from INTERESTED.
     */
    updateStatus: (
      id: string,
      body: { status: string; remarks?: string | null; nextActionDate?: string | null; nextStep?: string | null },
    ) => patch<{ success: boolean; entry: any }>(`/outreach/${id}/status`, body),
    touch: (id: string, body: TouchBody) => post<{ success: boolean; entry: any }>(`/outreach/${id}/touch`, body),
    setLastContact: (id: string, lastTouchedAt: string) =>
      patch<{ success: boolean; updated: number }>(`/outreach/${id}/last-contact`, { lastTouchedAt }),
    bulkLastContact: (ids: string[], lastTouchedAt: string) =>
      post<{ success: boolean; updated: number }>('/outreach/last-contact', { ids, lastTouchedAt }),
    promote: (id: string, body: Record<string, unknown> = {}) =>
      post<{ success: boolean; company: any; entry: any }>(`/outreach/${id}/promote`, body),
    import: (body: { csv?: string; dryRun?: boolean; force?: boolean }) =>
      post<ImportResult>('/outreach/import', body),
  },

  pipeline: {
    getBoard: () =>
      get<{
        success: boolean;
        stages: string[];
        columns: Record<string, any[]>;
        /** Open deals whose last touch is more than `staleDays` ago. */
        staleCount?: number;
        staleDays?: number;
        /**
         * Active deals only — no outcome and not in a closed stage — worked out
         * on the server by the one rule every screen shares. Lost stays in its
         * column and out of these. `value` and `weighted` are null without
         * money.figures.
         */
        headline?: { activeDeals: number; value: number | null; weighted: number | null };
        /** False without money.figures: every quotedValue is null. */
        canSeeValues?: boolean;
      }>('/proposals/pipeline'),
    funnel: () =>
      get<{
        success: boolean;
        months: number;
        steps: { step: string; in: number; movedOn: number; rate: number; read: string }[];
      }>('/proposals/funnel'),
  },

  proposals: {
    list: (params: Record<string, string> = {}) =>
      // canSeeValues is false without money.figures: every version's value is null.
      get<{
        success: boolean;
        proposals: any[];
        /** Every active deal in the register (not just this page), by the shared rule. Value null without money.figures. */
        active?: { count: number; value: number | null };
        canSeeValues?: boolean;
      }>(`/proposals?${new URLSearchParams(params)}`),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; proposal: any; version: any }>('/proposals', body),
    addVersion: (id: string, body: Record<string, unknown>) =>
      post<{ success: boolean; version: any }>(`/proposals/${id}/versions`, body),
    /** The one manual flag, Verbal yes. The deal stays open, so it carries its next step. */
    updateStage: (id: string, stage: string, step: NextStepBody = {}) =>
      patch<{ success: boolean; proposal: any }>(`/proposals/${id}/stage`, { stage, ...step }),
    /** A call, WhatsApp, email or meeting: moves the last touch to now and sets the next step. */
    touch: (id: string, body: TouchBody) => post<{ success: boolean; proposal: any }>(`/proposals/${id}/touch`, body),
    /** Corrects the record — a date, not in the future. Needs no next step. */
    setLastContact: (id: string, lastTouchedAt: string) =>
      patch<{ success: boolean; updated: number }>(`/proposals/${id}/last-contact`, { lastTouchedAt }),
    bulkLastContact: (ids: string[], lastTouchedAt: string) =>
      post<{ success: boolean; updated: number }>('/proposals/last-contact', { ids, lastTouchedAt }),
    /** null clears the override, reverting to the stage-derived default. */
    setProbability: (id: string, probabilityOverride: number | null) =>
      patch<{ success: boolean; proposal: any }>(`/proposals/${id}/probability`, { probabilityOverride }),
    win: (id: string, versionId: string) =>
      post<{ success: boolean; proposal: any }>(`/proposals/${id}/win`, { versionId }),
    lose: (id: string, lostReason: string) =>
      post<{ success: boolean; proposal: any }>(`/proposals/${id}/lose`, { lostReason }),
    /** A lost deal back on the board, at the stage it was lost from. */
    reopen: (id: string) => post<{ success: boolean; proposal: unknown; stage: string }>(`/proposals/${id}/reopen`),
    /**
     * Everything about a proposal. The figures (value, scope, link, sent date)
     * correct the winning version, or the latest, in place — a re-quote is
     * still a new version. Kind and company are refused once the deal is
     * closed, and the company once a proforma has gone out against it.
     */
    update: (
      id: string,
      body: {
        ownerId?: string;
        kind?: 'RETAINER' | 'PROJECT';
        companyId?: string;
        value?: number;
        scopeSummary?: string;
        fileUrl?: string | null;
        sentAt?: string;
        nextStep?: string | null;
        nextStepDate?: string | null;
        /** A lost deal only: correcting why. */
        lostReason?: string;
      },
    ) =>
      patch<{ success: boolean; proposal: any }>(`/proposals/${id}`, body),
    /**
     * Soft delete — §16. Only one nothing has happened to yet: the server
     * refuses a won or lost proposal, and one with a proforma against it.
     */
    remove: (id: string) => del<{ success: boolean }>(`/proposals/${id}`),
    restore: (id: string) => post<{ success: boolean }>(`/proposals/${id}/restore`),
    trash: () => get<{ success: boolean; proposals: any[] }>('/proposals/trash'),
  },

  /**
   * Proposal documents (AI Proposal Builder, phase 1): the text in sections,
   * the price in line items, Finalise and the PDF. Prices are Management's —
   * for anybody else a draft comes back without its figures.
   */
  proposalDocs: {
    forDeal: (proposalId: string) => get<ProposalDealDocs>(`/proposals/${proposalId}/documents`),
    /** Start v1: blank (a price logged by hand comes across as one line), or from one of the client's proformas. */
    start: (proposalId: string, body: { proformaId?: string } = {}) =>
      post<ProposalDocResponse>(`/proposals/${proposalId}/documents`, body),
    /** Two versions side by side. Figures only where both may be seen. */
    compare: (proposalId: string, a: string, b: string) =>
      get<ProposalCompare>(`/proposals/${proposalId}/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`),
    /** What a won proposal says its retainer or project should be — for the set-up forms. */
    handoff: (proposalId: string) => get<ProposalHandoff>(`/proposals/${proposalId}/handoff`),
    /** Management: what earlier final proposals charged for these services. */
    priceHistory: (docId: string, names: string[]) =>
      get<{ success: boolean; history: Record<string, PriceSuggestion[]> }>(
        `/proposals/documents/${docId}/price-history?names=${encodeURIComponent(names.join('|'))}`,
      ),
    /** Management: rates agreed with a client, one service at a time. */
    clientRates: (companyId?: string) =>
      get<{ success: boolean; rates: ClientRateRow[] }>(`/proposals/client-rates${companyId ? `?companyId=${encodeURIComponent(companyId)}` : ''}`),
    addClientRate: (body: { companyId: string; catalogItemId: string; agreedRate: number; validFrom?: string; validTo?: string | null; note?: string | null }) =>
      post<{ success: boolean; id: string }>('/proposals/client-rates', body),
    updateClientRate: (id: string, body: { agreedRate?: number; validTo?: string | null; note?: string | null }) =>
      patch<{ success: boolean }>(`/proposals/client-rates/${id}`, body),
    get: (docId: string) => get<ProposalDocResponse>(`/proposals/documents/${docId}`),
    save: (
      docId: string,
      body: { title?: string; sections?: ProposalSection[]; revisionNote?: string | null; layout?: ProposalLayout },
    ) => patch<ProposalDocResponse>(`/proposals/documents/${docId}`, body),
    /** Hand the draft to Management to price and finalise. */
    sendForReview: (docId: string) => post<ProposalDocResponse>(`/proposals/documents/${docId}/review`),
    /** Management: back to the writer, with what needs changing. */
    sendBack: (docId: string, note: string) => post<ProposalDocResponse>(`/proposals/documents/${docId}/send-back`, { note }),
    /** The writer (or Management): out of review and back to a draft, to change it. */
    withdraw: (docId: string) => post<ProposalDocResponse>(`/proposals/documents/${docId}/withdraw`),
    /** Ask the AI to write or change something. It answers with suggestions; nothing changes until accepted. */
    askAi: (docId: string, message: string) => post<ProposalDocResponse>(`/proposals/documents/${docId}/ai`, { message }),
    /** Accept or discard an AI answer's suggestions: all of them, some, and (Management) its staged prices. */
    applyAi: (docId: string, entryId: string, body: { action: 'accept' | 'discard'; changeIds?: string[]; lines?: boolean }) =>
      post<ProposalDocResponse>(`/proposals/documents/${docId}/ai/${entryId}`, body),
    /** The same document as a Word file. */
    docxUrl: (docId: string) => fileUrl(`/proposals/documents/${docId}/docx`),
    discard: (docId: string) => del<{ success: boolean }>(`/proposals/documents/${docId}`),
    /** The lines, and (when given) how the one-time fee is paid; null clears the split. */
    setLines: (docId: string, items: ProposalLineDraft[], milestoneSplit?: MilestoneShare[] | null) =>
      put<ProposalDocResponse>(
        `/proposals/documents/${docId}/line-items`,
        milestoneSplit === undefined ? { items } : { items, milestoneSplit },
      ),
    /** What the lines would come to, without saving them: the Pricing tab's live totals. */
    price: (docId: string, items: ProposalLineDraft[]) =>
      post<{ success: boolean; price: ProposalPrice }>(`/proposals/documents/${docId}/price`, { items }),
    overrideFloor: (docId: string, reason: string) =>
      post<ProposalDocResponse>(`/proposals/documents/${docId}/floor-override`, { reason }),
    finalise: (docId: string) => post<ProposalDocResponse>(`/proposals/documents/${docId}/finalise`),
    newVersion: (docId: string, revisionNote?: string) =>
      post<ProposalDocResponse>(`/proposals/documents/${docId}/versions`, { revisionNote: revisionNote || null }),
    preview: (docId: string) => get<{ success: boolean; html: string }>(`/proposals/documents/${docId}/preview`),
    /** A link, not a fetch: the browser downloads it with the session cookie. */
    pdfUrl: (docId: string) => fileUrl(`/proposals/documents/${docId}/pdf`),
    markSent: (docId: string, step: NextStepBody = {}) =>
      post<{ success: boolean; version: { id: string; n: number }; stage: string }>(`/proposals/documents/${docId}/mark-sent`, step),
    /** With a client, Management also gets the rate agreed with them per service. */
    catalog: (all = false, companyId?: string) => {
      const q = new URLSearchParams();
      if (all) q.set('all', '1');
      if (companyId) q.set('companyId', companyId);
      const qs = q.toString();
      return get<{ success: boolean; items: ServiceCatalogItem[] }>(`/proposals/catalog${qs ? `?${qs}` : ''}`);
    },
    addService: (body: ServiceCatalogInput) => post<{ success: boolean; item: ServiceCatalogItem }>('/proposals/catalog', body),
    updateService: (id: string, body: Partial<ServiceCatalogInput>) =>
      patch<{ success: boolean; item: ServiceCatalogItem }>(`/proposals/catalog/${id}`, body),
    floors: () => get<{ success: boolean; floorBase: number; floors: Record<string, number> }>('/proposals/pricing-setup'),
    saveFloors: (floorBase: number, floors: Record<string, number>) =>
      patch<{ success: boolean; floorBase: number; floors: Record<string, number> }>('/proposals/pricing-setup', { floorBase, floors }),
  },

  /** My Work's Follow-ups: my deals and leads with a next step due today, overdue, or tomorrow. */
  followUps: {
    list: () => getFull<{ success: boolean; today: string; items: FollowUpItem[] }>('/follow-ups'),
  },

  proformas: {
    list: (params: Record<string, string> = {}) =>
      get<{ success: boolean; proformas: any[] }>(`/proformas?${new URLSearchParams(params)}`),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; proforma: any }>('/proformas', body),
    updateStatus: (id: string, status: string) =>
      patch<{ success: boolean; proforma: any }>(`/proformas/${id}/status`, { status }),
    /**
     * One proforma per retainer month, raised together — filled from the
     * client's billing details, the month's fee and the retainer's GST rate.
     * A month that cannot be raised is skipped and says why; the rest go out.
     */
    raiseForRetainerMonths: (monthCardIds: string[]) =>
      post<{
        success: boolean;
        created: { monthCardId: string; proformaId: string; number: string; companyName: string }[];
        skipped: { monthCardId: string; companyName: string; reason: string }[];
      }>('/proformas/retainer-months', { monthCardIds }),
    /** Only while the proforma is still UNPAID — the server refuses it otherwise. */
    update: (id: string, body: Record<string, unknown>) =>
      patch<{ success: boolean; proforma: any }>(`/proformas/${id}`, body),
    /** A link, not a fetch — the browser downloads it with the session cookie. */
    /** The whole document, line items included — what the list deliberately omits. */
    get: (id: string) => get<{ success: boolean; proforma: any }>(`/proformas/${id}`),
    pdfUrl: (id: string) => fileUrl(`/proformas/${id}/pdf`),
    /** CR-02 §10 — the send form's defaults, and the send itself. */
    emailDefaults: (id: string) => get<DocumentEmailDefaults>(`/proformas/${id}/email`),
    email: (id: string, body: Record<string, unknown>) =>
      post<{ success: boolean; sent: boolean; to: string }>(`/proformas/${id}/email`, body),
  },

  /**
   * The studio own work, in named pieces.
   *
   * A bucket that groups internal tasks and holds no money -- no client, no
   * value, no invoice. See routes/internalProjects.ts on why that is a schema
   * guarantee rather than a convention.
   */
  internalProjects: {
    /**
     * Every internal project with its progress, and `general`: the open and
     * overdue internal tasks filed under no project (the caller's scope).
     */
    list: (status?: string) =>
      get<{ success: boolean; today: string; projects: InternalProject[]; general: { open: number; overdue: number } }>(
        `/internal-projects${status ? `?status=${status}` : ''}`,
      ),
    /** One bucket and the tasks under it — what the project page reads. */
    get: (id: string) =>
      get<{ success: boolean; project: any }>(`/internal-projects/${id}`),
    create: (body: InternalProjectBody) =>
      post<{ success: boolean; project: InternalProject }>('/internal-projects', body),
    update: (id: string, body: Record<string, unknown>) =>
      patch<{ success: boolean; project: InternalProject }>(`/internal-projects/${id}`, body),
    /** Only an empty one -- a bucket with work under it is marked done instead. */
    remove: (id: string) => del(`/internal-projects/${id}`),
  },

  tasks: {
    my: () =>
      get<{
        success: boolean;
        counts: any;
        tasks: { today: any[]; overdue: any[]; thisWeek: any[]; later: any[]; completed: any[] };
        /** One working day in minutes — what "a day" of elapsed time means. */
        dayMinutes?: number;
        /** How many days of finished work `completed` holds (14), and whether there is older. */
        doneDays?: number;
        hasOlderDone?: boolean;
      }>('/tasks/my'),
    /** "Show older" under My Work's Done group: finished work before the last 14 days, 50 at a time. */
    myDoneOlder: (skip: number) =>
      get<{ success: boolean; tasks: any[]; hasMore: boolean; nextSkip: number }>(`/tasks/my/done?skip=${skip}`),
    list: (params: Record<string, string> = {}) =>
      get<{ success: boolean; tasks: any[] }>(`/tasks?${new URLSearchParams(params)}`),
    /** One task, in a My Work row's shape — what a /my-work?task=… link opens when it is not on your list. */
    one: (id: string) => get<{ success: boolean; task: Record<string, unknown> }>(`/tasks/${id}`),
    /**
     * Every task in the agency, for `work.all` — Head and Management.
     *
     * Separate from `list` because it answers a different question: `list` is
     * "the tasks on this job", narrowed to the caller unless they run the work,
     * and this is "what is everybody carrying", with the client and the job
     * attached to each row.
     */
    all: (params: Record<string, string> = {}) =>
      get<{
        success: boolean;
        tasks: any[];
        /** The clients that have work, for the filter — from every task, not the filtered ones. */
        clients: { id: string; name: string }[];
        /** Whether anything has no client at all, so "Internal" is worth offering. */
        hasInternal: boolean;
        /** Whether any internal task is filed under no project — "Internal — no project". */
        hasNoProject: boolean;
        /**
         * Every project with work in it — one-off (`P:`), inside a retainer
         * (`RP:`) or internal (`IP:`) — with the client it is for.
         */
        projects: { value: string; name: string; client: string; companyId: string | null }[];
        counts: { total: number; open: number; waiting: number; overdue: number; unassigned: number };
      }>(`/tasks/all?${new URLSearchParams(params)}`),
    /**
     * Everything a task form can offer, in one call.
     *
     * Names and ids only — nothing with a value on it — which is why it needs
     * only `work.own`. The pickers used to be built from /companies and
     * /internal-projects, whose permissions nobody but Management holds
     * together, so everyone else met empty dropdowns.
     */
    targets: () =>
      get<{
        success: boolean;
        companies: { id: string; name: string; jobs: any[] }[];
        internalProjects: { id: string; name: string }[];
      }>('/tasks/targets'),
    /**
     * What this person picked on the last task they wrote down themselves
     * (Ease Plan 1): its type of work and what it belongs to — the target
     * only while it is still offered — plus the studio's today.
     */
    lastChoices: () =>
      get<{ success: boolean; today: string; choices: LastTaskChoices | null }>('/tasks/my/last-choices'),
    /** One client's months and live projects, for a task filed inside their work. */
    companyTargets: (companyId: string) =>
      get<{ success: boolean; monthCards: { id: string; month: string }[]; projects: { id: string; name: string }[] }>(
        `/tasks/targets/company/${companyId}`,
      ),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; task: any }>('/tasks', body),
    /**
     * The order of one group on the caller's own My Work, top to bottom.
     * Only ever the caller's own desk — see PUT /tasks/my/order.
     */
    saveMyOrder: (taskIds: string[]) => put<{ success: boolean }>('/tasks/my/order', { taskIds }),
    /** One column of the Workboard, top to bottom — its own order, so My Work's stays as it was. */
    saveBoardOrder: (taskIds: string[]) => put<{ success: boolean }>('/tasks/my/board-order', { taskIds }),
    /** Title, assignee, due date, priority, notes — any subset. Status has its own route. */
    update: (id: string, body: Record<string, unknown>) =>
      patch<{ success: boolean; task: any }>(`/tasks/${id}`, body),
    /**
     * Delete — final, there is no restore for a task. Refused with a 400 once
     * a task is finished, because its timing is already counted towards how
     * long this kind of work takes.
     */
    remove: (id: string) => del<{ success: boolean }>(`/tasks/${id}`),
    /** The Undo on the delete toast. */
    restore: (id: string) => post<{ success: boolean }>(`/tasks/${id}/restore`),
    updateStatus: (id: string, status: string) =>
      patch<{ success: boolean; task: any }>(`/tasks/${id}/status`, { status }),
    /** On hold, waiting on the client, someone else, or — null — nothing in particular. */
    wait: (id: string, waitingOn: 'CLIENT' | 'ANOTHER_PERSON' | null) =>
      post<{ success: boolean; task: any }>(`/tasks/${id}/wait`, { waitingOn }),
    resume: (id: string) =>
      post<{ success: boolean; task: any }>(`/tasks/${id}/resume`),
    /**
     * "Working on this now" — one of the caller's own open tasks becomes their
     * one current task, replacing any other. A To do task moves to In progress.
     * Clearing it is `me.clearFocus`.
     */
    focus: (id: string) => post<{ success: boolean; focus: MyFocus }>(`/tasks/${id}/focus`),
  },

  retainers: {
    list: (params: Record<string, string> = {}) =>
      get<{ success: boolean; retainers: any[] }>(`/retainers?${new URLSearchParams(params)}`),
    get: (id: string) => get<{ success: boolean; retainer: any }>(`/retainers/${id}`),
    /** Retainer health plan: what the client is promised each month, archived ones included. */
    deliverables: (id: string) => get<{ success: boolean; deliverables: RetainerDeliverable[] }>(`/retainers/${id}/deliverables`),
    /** The whole list, in order — one left out is archived; a new one is promised from this month on. */
    saveDeliverables: (id: string, deliverables: { id?: string; name: string; perMonth: number }[]) =>
      put<{ success: boolean; deliverables: RetainerDeliverable[]; added: number }>(`/retainers/${id}/deliverables`, { deliverables }),
    /** The deliverables a task on this month (or retainer project) can count towards. */
    deliverablesFor: (where: { monthCardId?: string | null; retainerProjectId?: string | null }) => {
      const q = new URLSearchParams();
      if (where.monthCardId) q.set('monthCardId', where.monthCardId);
      else if (where.retainerProjectId) q.set('retainerProjectId', where.retainerProjectId);
      return get<{ success: boolean; deliverables: { id: string; name: string; perMonth: number }[] }>(`/retainers/deliverables-for?${q}`);
    },
    /** This month's own promised count for one deliverable. */
    setMonthPromise: (id: string, month: string, deliverableId: string, promised: number) =>
      patch<{ success: boolean }>(`/retainers/${id}/month-cards/${month}/deliverables/${deliverableId}`, { promised }),
    /** A ± for work done outside Flowzen, with the reason. */
    adjustDelivered: (id: string, month: string, deliverableId: string, delta: number, reason: string) =>
      post<{ success: boolean }>(`/retainers/${id}/month-cards/${month}/deliverables/${deliverableId}/adjustments`, { delta, reason }),
    /** How the client is this month: GREEN / AMBER / RED, or null to clear. */
    setHealth: (id: string, month: string, health: ClientHealth | null, note?: string | null) =>
      patch<{ success: boolean }>(`/retainers/${id}/month-cards/${month}/health`, { health, ...(note !== undefined ? { note } : {}) }),
    /** The signed contract, as a link — or null. */
    setContract: (id: string, contractUrl: string | null) =>
      patch<{ success: boolean; contractUrl: string | null }>(`/retainers/${id}/contract`, { contractUrl }),
    /** Profit by client for one month, retainers only — see the route's own comment for why projects aren't mixed in. */
    profitability: (month?: string) =>
      get<{
        success: boolean;
        month: string;
        /** `costed: false` — nothing put against the month yet, so its profit is unknown. */
        rows: { companyId: string; companyName: string; revenue: number; externalCost: number; peopleCost: number; profit: number; marginPercent: number; costed: boolean }[];
        /** Profit and margin over the costed months only; the rest are counted apart. */
        totals: {
          revenue: number;
          externalCost: number;
          peopleCost: number;
          profit: number;
          marginPercent: number;
          costedRevenue: number;
          uncostedCount: number;
          uncostedRevenue: number;
        };
        /** What this profit cannot see: missing salaries, an unconfirmed time split. */
        warnings?: string[];
      }>(`/retainers/profitability${month ? `?month=${month}` : ''}`),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; retainer: any }>('/retainers', body),
    /**
     * Correct the arrangement itself. `renewalDate` is not a field here — the
     * server derives it from start + term, so sending one would be ignored.
     *
     * `repriceOpenMonth` decides what a new rate does to the month you are part
     * way through: a month card snapshots its revenue when it opens, so
     * without this the change is invisible until the next roll and the current
     * month bills at the old figure. `repricedCards` in the reply says how many
     * actually moved — never a closed or already-invoiced one.
     */
    update: (
      id: string,
      body: {
        monthlyValue?: number;
        startDate?: string;
        termMonths?: number | null;
        ownerId?: string;
        repriceOpenMonth?: boolean;
      },
    ) =>
      patch<{
        success: boolean;
        retainer: any;
        repricedCards: number;
        /** Proformas still out at the old fee, for an open month — to cancel and raise again. */
        staleProformas?: { id: string; number: string; amount: number; month: string; monthCardId: string }[];
      }>(`/retainers/${id}`, body),
    /** The named pieces of work inside a retainer. No money on any of them. */
    projects: (id: string) =>
      get<{ success: boolean; projects: RetainerProject[] }>(`/retainers/${id}/projects`),
    createProject: (id: string, body: Record<string, unknown>) =>
      post<{ success: boolean; project: RetainerProject }>(`/retainers/${id}/projects`, body),
    updateProject: (id: string, projectId: string, body: Record<string, unknown>) =>
      patch<{ success: boolean; project: RetainerProject }>(`/retainers/${id}/projects/${projectId}`, body),
    /** The tasks done under it are kept — they stay on their month card. */
    /**
     * One project inside a retainer, opened — its tasks across every month it
     * touches, grouped by the month that bills them. `projectId` may be the
     * literal `none` for the work that belongs to no project.
     */
    projectTasks: (id: string, projectId: string) =>
      get<{
        success: boolean;
        project: any | null;
        months: { month: string; status: string; tasks: any[] }[];
        total: number;
      }>(`/retainers/${id}/projects/${projectId}/tasks`),
    deleteProject: (id: string, projectId: string) =>
      del<{ success: boolean; tasksKept: number }>(`/retainers/${id}/projects/${projectId}`),
    /**
     * End it. Until this existed a retainer, once started, ran for ever — the
     * monthly roll kept opening cards and spawning tasks for a client who had
     * gone, and MRR kept counting them.
     */
    /** A stopped retainer running again: this month gets a card if it has none. */
    resume: (id: string) =>
      post<{ success: boolean; retainer: unknown; monthOpened: string | null; thisMonthClosed: boolean }>(
        `/retainers/${id}/resume`,
      ),
    stop: (id: string, reason: string) =>
      post<{ success: boolean; retainer: any; closedMonths: string[]; removedMonths: string[] }>(
        `/retainers/${id}/stop`,
        { reason },
      ),
    getMonthCard: (id: string, month: string) =>
      get<{ success: boolean; monthCard: any }>(`/retainers/${id}/month-cards/${month}`),
    /**
     * Putting a closed month back into play. setup.admin only, and the reason
     * goes on the record — a closed month is a reported month, so reopening it
     * is the exception rather than a step on the way to entering a cost.
     */
    reopenMonth: (id: string, month: string, reason: string) =>
      post<{ success: boolean; month: string }>(`/retainers/${id}/month-cards/${month}/reopen`, { reason }),
    rollMonth: (month?: string) =>
      post<{ success: boolean; createdCards: number; createdTasks: number }>('/retainers/roll-month', { month }),
  },

  projects: {
    list: (params: Record<string, string> = {}) =>
      get<any>(`/projects?${new URLSearchParams(params)}`),
    get: (id: string) =>
      get<{ success: boolean; project: any }>(`/projects/${id}`),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; project: any; id?: string }>('/projects', body),
    update: (id: string, body: Record<string, unknown>) => patch(`/projects/${id}`, body),
    delete: (id: string) => del(`/projects/${id}`),
    /**
     * "Did we make money on that job", for the one-off work.
     *
     * Kept apart from `retainers.profitability` and never summed with it —
     * brief §8: retainer and one-time money are "reported split by Retainer and
     * One time, never summed into a single figure". A month of retainer
     * revenue and a project's whole contract value are different kinds of
     * number.
     */
    profitability: (params: Record<string, string> = {}) =>
      getFull<{
        rows: ProjectProfitRow[];
        totals: { delivered: ProjectProfitTotals; live: ProjectProfitTotals };
        atRisk: number;
      }>(`/projects/profitability?${new URLSearchParams(params)}`),
    trash: () => get<{ success: boolean; projects: any[] }>('/projects/trash'),
    restore: (id: string) => post<{ success: boolean }>(`/projects/${id}/restore`),
    updateMilestone: (id: string, milestoneId: string, status: string) =>
      patch<{ success: boolean; milestone: any }>(`/projects/${id}/milestones/${milestoneId}`, { status }),
    addMilestone: (id: string, body: { label: string; percent: number; amount: number }) =>
      post<{ success: boolean; milestone: any }>(`/projects/${id}/milestones`, body),
    editMilestone: (id: string, milestoneId: string, body: { label?: string; percent?: number; amount?: number }) =>
      patch<{ success: boolean; milestone: any }>(`/projects/${id}/milestones/${milestoneId}`, body),
    deleteMilestone: (id: string, milestoneId: string) =>
      del<{ success: boolean }>(`/projects/${id}/milestones/${milestoneId}`),
    createTask: (body: Record<string, unknown>) => post('/tasks', body),
    /** Only ever called with `{status: 'DONE'}` from the command palette's "Mark done" action. */
    updateTask: (id: string, body: Record<string, unknown>) => patchFull(`/tasks/${id}/status`, body),
  },

  allocations: {
    /** With a department: My Department's Time split — its people, percentages only. */
    list: (month: string, departmentId?: string) =>
      get<{
        success: boolean;
        month: string;
        /** Whether the caller may see salary figures. Masked values come back
         *  as null, which is indistinguishable from a genuine zero. */
        canSeeFigures: boolean;
        members: {
          id: string; name: string; email: string; dept: string; preset: string;
          monthlyCost: number | null; totalPercent: number;
          capacityStatus: 'OVERALLOCATED' | 'FULL' | 'AVAILABLE'; isConfirmed: boolean;
          allocations: {
            id: string; workType: string; workId: string; monthCardId: string | null; projectId: string | null;
            percent: number; proposedPercent: number; salaryCost: number | null;
            confirmedAt: string | null; confirmedBy: { id: string; name: string } | null; jobTitle: string;
          }[];
        }[];
        summary: { totalMembers: number; fullyAllocated: number; availableCapacity: number; overallocated: number };
      }>(`/allocations?month=${month}${departmentId ? `&departmentId=${departmentId}` : ''}`),
    bulkSave: (body: { userId: string; month: string; allocations: { workType: string; workId: string; monthCardId?: string | null; projectId?: string | null; percent: number; proposedPercent?: number }[] }) =>
      post<{ success: boolean; message: string }>('/allocations/bulk', body),
    confirm: (month: string, userIds?: string[]) =>
      post<{ success: boolean; confirmedCount: number }>('/allocations/confirm', { month, userIds }),
  },

  costs: {
    /** GET /costs returns `{success, data, costs, meta}` with `data`/`costs` the same array — the auto-unwrap resolves straight to that array, same as activities.list(). */
    list: (params: Record<string, string> = {}) =>
      get<any[]>(`/costs?${new URLSearchParams(params)}`),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; cost: any }>('/costs', body),
    /** Confirms an auto-rolled recurring cost draft — see workers/recurringCost.cron.ts. */
    confirm: (id: string) => patch<{ success: boolean; cost: any }>(`/costs/${id}/confirm`),
    /** Correcting one. A mistyped amount used to be uncorrectable. */
    update: (id: string, body: Record<string, unknown>) =>
      patch<{ success: boolean; cost: any }>(`/costs/${id}`, body),
    delete: (id: string) => del(`/costs/${id}`),
    /** Same call, named the way the screens read it. */
    remove: (id: string) => del(`/costs/${id}`),
    trash: () => get<{ success: boolean; costs: any[] }>('/costs/trash'),
    restore: (id: string) => post<{ success: boolean }>(`/costs/${id}/restore`),
  },

  /** The caller's own things — for now, what they said they are working on. */
  me: {
    /** What I said I am working on now, or null. */
    focus: () => get<{ success: boolean; focus: MyFocus | null }>('/me/focus'),
    clearFocus: () => del<{ success: boolean }>('/me/focus'),
    /** My Work's Getting started card (Ease Plan 2): each step, worked out from what already exists. */
    gettingStarted: () => get<{ success: boolean } & GettingStarted>('/me/getting-started'),
    /** Hide on the card; Profile's "Show the getting-started list again" is `false`. */
    setGettingStartedHidden: (hidden: boolean) =>
      patch<{ success: boolean; hidden: boolean }>('/me/getting-started', { hidden }),
  },

  team: {
    /**
     * Team → Board: one row per person — Now, Next up, plain counts — and
     * "Needs attention". A Head gets the departments they lead.
     */
    board: (params: Record<string, string> = {}) => get<TeamBoard>(`/team/board?${new URLSearchParams(params)}`),
    capacity: (params: Record<string, string> = {}) =>
      get<{
        success: boolean;
        departments: Department[];
        members: any[];
        /** Tasks on hold for a client, each counted once however many people share it. */
        waitingOnClientCount?: number;
        /** Open and overdue tasks across these people, each task once however many share it. */
        openTaskCount?: number;
        overdueTaskCount?: number;
      }>(`/team/capacity?${new URLSearchParams(params)}`),
    /**
     * Name + id only, for an owner picker — gated on nothing but being logged in, unlike capacity.
     * Everybody, so a Head can assign across departments; `scoped` narrows it to a Head's own
     * people, for filters over work they manage.
     */
    members: (opts: { scoped?: boolean } = {}) =>
      get<{
        success: boolean;
        members: { id: string; name: string; designation: string | null; dept: string; departmentId: string | null; alsoIn: string[] }[];
      }>(`/team/members${opts.scoped ? '?scoped=1' : ''}`),
    /** Whose people the caller manages: everybody, or the departments they lead. */
    scope: () => get<{ success: boolean; scope: TeamScope }>('/team/scope'),
    /**
     * One person with the work actually on them — every task, and the project
     * or retainer month it belongs to. The capacity list counts tasks and
     * never names one, which is why it could say somebody was at 333% and
     * nothing about what of.
     */
    get: (id: string) => get<{ success: boolean; member: any; tasks: any[] }>(`/team/${id}`),
  },



  activities: {
    /**
     * The backend's envelope carries the same array as both `data` and
     * `activities` — and `request()` unwraps to `payload.data` whenever it's
     * present, so this resolves to the bare array, not `{activities: [...]}`.
     */
    list: (params: Record<string, string>) => get<any[]>(`/activities?${new URLSearchParams(params)}`),
    /** `occurredAt` defaults to now but is editable — that is the point (§3.9). */
    log: (body: Record<string, unknown>) => post('/activities', body),
  },

  users: {
    list: () => get<Member[]>('/users'),
    /**
     * Emails the invitation, and returns the link either way.
     *
     * `emailed` says which happened. The link is always present because a screen
     * that hid it on the assumption delivery worked would leave an admin unable
     * to invite anybody the first time a mail server refused a connection.
     */
    invite: (body: { name: string; email: string; departmentId: string; preset: string }) =>
      postFull<{
        data: {
          user: { id: string; name: string; email: string; dept: string; preset: string; active: boolean };
          inviteToken: string;
          inviteLink: string;
          emailed: boolean;
        };
        message?: string;
      }>('/users/invite', body),
    /**
     * Off the "Not signed in" list: an invitation cancelled, or a switched-off
     * person removed for good. Never a live account. History keeps the name.
     */
    remove: (id: string) => del<{ success: boolean; message: string }>(`/users/${id}`),
    /** A fresh seven-day link on a pending invitation; the link comes back either way. */
    resendInvite: (id: string) =>
      post<{ inviteLink: string; expiresInDays: number } & Delivery>(`/users/${id}/resend-invite`),
    /** An hour, not seven days — this is a way into a live account. */
    resetLink: (id: string) =>
      post<{ link: string; expiresInMinutes: number } & Delivery>(
        `/users/${id}/reset-link`,
      ),
    /** Edits access (preset + extra permission switches) and monthly cost — setup.admin only. */
    /**
     * `active: false` is refused with a 409 while the person is still holding
     * company equipment. `force` is the second press — see DeactivateModal.
     */
    update: (
      id: string,
      body: {
        preset?: string;
        permissions?: string[];
        monthlyCost?: number;
        departmentId?: string;
        /** "Also works in" (Departments Plan 5): every other department, by id. */
        alsoIn?: string[];
        active?: boolean;
        force?: boolean;
      },
    ) =>
      patchFull<{
        data: {
          id: string;
          name: string;
          dept: string;
          preset: string;
          permissions: string[];
          monthlyCost: unknown;
          alsoIn?: { id: string; name: string }[];
        };
      }>(`/users/${id}`, body),
  },

  profile: {
    get: () => get<Profile>('/profile'),
    update: (body: Record<string, unknown>) => patch<Partial<Profile>>('/profile', body),
    /** Every other session dies with the change, this one included. */
    setPassword: (body: { currentPassword?: string; newPassword: string }) =>
      post<{ signedOutEverywhere: boolean }>('/profile/password', body),
    /**
     * Their own menu (Ease Plan 3): pinned and hidden sidebar hrefs. The server
     * keeps only items this person can see now, and answers with what it kept.
     */
    saveMenu: (body: { pinned: string[]; hidden: string[] }) =>
      patch<{ success: boolean; pinned: string[]; hidden: string[] }>('/profile/menu', body),
  },

  /**
   * One box over everything. What comes back is already filtered by role on the
   * server — quotations and invoices are absent for anyone below Admin.
   */
  search: (q: string) =>
    get<{
      companies: { id: string; name: string; status: string }[];
      deals: { id: string; title: string | null; company: { id: string; name: string }; stage: { name: string } }[];
      projects: { id: string; name: string; company: { name: string } }[];
      tasks: { id: string; title: string; context: string | null; href: string }[];
      quotes: { id: string; number: string; company: { name: string } }[];
      invoices: { id: string; number: string; company: { name: string } }[];
    }>(`/search?q=${encodeURIComponent(q)}`),

  /**
   * The money screen's figures, worked out on the server over every row
   * (Money Plan 2). Invoice and payment amounts include GST; fees and profit
   * revenue are before GST.
   */
  money: {
    summary: (from: string, to: string) =>
      getFull<MoneySummary>(`/money/summary?${new URLSearchParams({ from, to })}`),
    profit: (month: string) => getFull<CompanyProfit>(`/money/profit?month=${encodeURIComponent(month)}`),
    milestones: () => getFull<{ success: boolean; rows: MilestoneToBill[] }>('/money/milestones'),
    /** One page of invoices, with how many there are in all. */
    invoicesPage: (params: Record<string, string>) =>
      getFull<{ success: boolean; data: any[]; meta: PageMeta }>(`/invoices?${new URLSearchParams(params)}`),
    /** One page of costs, with the count and the total of every matching row. */
    costsPage: (params: Record<string, string>) =>
      getFull<{ success: boolean; data: any[]; meta: PageMeta; totalAmount: number | null }>(`/costs?${new URLSearchParams(params)}`),
  },

  invoices: {
    /**
     * Every retainer's month and where its billing has got to — the month
     * asked for (this one by default) plus any earlier month still unpaid.
     */
    retainerBilling: (month?: string, retainerId?: string) => {
      const q = new URLSearchParams();
      if (month) q.set('month', month);
      // Every month of one retainer, for its own page.
      if (retainerId) q.set('retainerId', retainerId);
      const qs = q.toString();
      return get<RetainerBillingResponse>(`/invoices/retainer-billing${qs ? `?${qs}` : ''}`);
    },
    /** From the 25th: open next month for a retainer billed in advance, so its proforma can go out early. */
    openEarly: (retainerId: string) =>
      post<{ success: boolean; monthCardId: string; month: string }>('/invoices/retainer-billing/early', { retainerId }),
    /**
     * Retainer months carrying no invoice — the billing work list.
     *
     * Distinct from `isAwaiting` in lib/invoice-state, which is about an
     * invoice awaiting PAYMENT. This is the step before: work finished and
     * never billed at all.
     */
    awaiting: () =>
      get<{
        success: boolean;
        rows: {
          id: string;
          month: string;
          companyId: string;
          companyName: string;
          revenue: number;
          status: string;
          closedAt: string | null;
          due: boolean;
          retainerStopped: boolean;
        }[];
        dueCount: number;
        dueTotal: number;
        upcomingCount: number;
      }>('/invoices/awaiting'),
    create: (body: Record<string, unknown>) =>
      post<{ success: boolean; invoice: any }>('/invoices', body),
    recordPayment: (id: string, body: Record<string, unknown>) =>
      post<{ success: boolean; payment: any; invoice: any; isFullySettled: boolean }>(`/invoices/${id}/payments`, body),
    /** Correct what was entered — number, amount and GST, dates. Not below what has been received. */
    update: (
      id: string,
      body: { number?: string; amount?: number; gstAmount?: number | null; raisedAt?: string; dueAt?: string; reason?: string },
    ) => patch<Record<string, any>>(`/invoices/${id}`, body),
    /** Correct a payment. The invoice follows: settled, or owed again. */
    updatePayment: (id: string, paymentId: string, body: Record<string, unknown>) =>
      patch<{ success: boolean; payment: any; invoice: { id: string; status: string } }>(`/invoices/${id}/payments/${paymentId}`, body),
    /**
     * A payment recorded by mistake. If it settled the invoice, the invoice is owed again.
     * On a paid invoice only an admin may, with a reason (kept on the record).
     */
    removePayment: (id: string, paymentId: string, reason?: string) =>
      del<{ success: boolean; invoice: { id: string; status: string } }>(
        `/invoices/${id}/payments/${paymentId}`,
        reason ? { reason } : undefined,
      ),
    /**
     * The invoice should not be here at all. Kept as Cancelled; the month,
     * proforma or milestone it was entered against goes back a step. Refused
     * while payments are recorded against it.
     */
    cancel: (id: string) => post<{ success: boolean }>(`/invoices/${id}/cancel`),
    /**
     * One invoice, with its document and line items.
     *
     * Typed as the invoice itself, not `{ invoice }` — this endpoint answers
     * under `data`, and `request` above unwraps that. Declaring the wrapper
     * compiles perfectly well and hands the caller `undefined` at runtime,
     * which is exactly how the document form silently failed to prefill.
     */
    get: (id: string) => get<Record<string, any>>(`/invoices/${id}`),
    /**
     * The printable tax invoice (CR-02). Replaces the document wholesale —
     * the server recomputes every figure from the lines, and sets the
     * invoice's amount to the document total.
     */
    saveDocument: (id: string, body: Record<string, unknown>) =>
      put<Record<string, any>>(`/invoices/${id}/document`, body),
    /** A link, not a fetch — 400s until the document above exists. */
    pdfUrl: (id: string) => fileUrl(`/invoices/${id}/pdf`),
    emailDefaults: (id: string) => get<DocumentEmailDefaults>(`/invoices/${id}/email`),
    email: (id: string, body: Record<string, unknown>) =>
      post<{ success: boolean; sent: boolean; to: string }>(`/invoices/${id}/email`, body),
  },

  /**
   * The equipment register.
   *
   * `access` rides on the list and detail responses rather than being derived
   * on the client from `user.permissions`. The server is the one that decides,
   * and a second copy of that decision in the browser is a second thing to
   * keep in step — the exact failure the sidebar rewrite was about.
   */
  assets: {
    list: (params: Record<string, string> = {}) =>
      get<AssetListItem[]>(`/assets?${new URLSearchParams(params)}`),
    listFull: (params: Record<string, string> = {}) =>
      apiFull<{
        data: AssetListItem[];
        access: AssetAccess;
        /** Tab counts from the register, NOT from the rows returned. */
        counts: { all: number; out: number; repair: number; retired: number };
        meta: { total: number };
        /** The stock check, for the asset managers: how many held items are not ticked yet. */
        check?: { open: boolean; startDay?: string; notConfirmed: number };
      }>('GET', `/assets?${new URLSearchParams(params)}`),
    summary: () => apiFull<{ data: AssetSummary; access: AssetAccess }>('GET', '/assets/summary'),
    outNow: () => get<AssetMovementRow[]>('/assets/out-now'),
    availability: (from: string, to: string) =>
      get<
        (AssetListItem & {
          available: boolean;
          busyUntil: string | null;
          busyWith: { id: string; name: string } | null;
          dueBackBeforeWindow: boolean;
        })[]
      >(
        `/assets/availability?from=${from}&to=${to}`,
      ),
    register: (fy?: string) =>
      get<AssetRegister>(`/assets/register${fy ? `?fy=${fy}` : ''}`),
    nextTag: (category: string) => get<{ tag: string }>(`/assets/next-tag?category=${category}`),
    get: (id: string) => apiFull<{ data: AssetDetail; access: AssetAccess }>('GET', `/assets/${id}`),
    create: (body: Record<string, unknown>) =>
      postFull<{ data: AssetListItem; warnings: string[] }>('/assets', body),
    /** `commit: false` reports what WOULD happen and writes nothing. */
    import: (body: { csv: string; commit: boolean }) =>
      post<{
        dryRun: boolean;
        willCreate?: number;
        created?: number;
        problems: { row: number; reason: string }[];
        preview?: { row: number; name: string; category: string; purchasePrice: number; heldBy: string | null }[];
      }>('/assets/import', body),
    update: (id: string, body: Record<string, unknown>) => patch<AssetListItem>(`/assets/${id}`, body),
    remove: (id: string) => del<{ success: boolean }>(`/assets/${id}`),
    retire: (id: string, body: Record<string, unknown>) => post<AssetListItem>(`/assets/${id}/retire`, body),
    /** Retired, sold or lost — back in stock (it turned up, or was retired by mistake). */
    reinstate: (id: string, body: { condition?: string; note?: string | null } = {}) =>
      post<AssetListItem>(`/assets/${id}/reinstate`, body),
    assign: (id: string, body: Record<string, unknown>) => post(`/assets/${id}/assign`, body),
    /** `warnings`: somebody else's shoot the due-back date runs into. Never a refusal. */
    checkout: (id: string, body: Record<string, unknown>) =>
      post<{ success: boolean; warnings?: string[] }>(`/assets/${id}/checkout`, body),
    checkin: (id: string, body: Record<string, unknown>) => post(`/assets/${id}/return`, body),
    transfer: (id: string, body: Record<string, unknown>) => post(`/assets/${id}/transfer`, body),
    maintenance: (id: string, body: Record<string, unknown>) => post(`/assets/${id}/maintenance`, body),
    closeMaintenance: (id: string, mid: string, body: Record<string, unknown>) =>
      patch(`/assets/${id}/maintenance/${mid}`, body),
    heldBy: (userId: string) =>
      get<HeldAsset[]>(`/users/${userId}/assets`),
    trash: () => get<{ success: boolean; assets: AssetListItem[] }>('/assets/trash'),
    restore: (id: string) => post<{ success: boolean }>(`/assets/${id}/restore`),

    // ── People report the kit they hold (assets self-service plan) ──
    /** The kit I hold, the stock check, and my requests. */
    mine: () => apiFull<MyKit>('GET', '/assets/mine'),
    /** Report new kit, a problem, a hand-back or "not with me". */
    report: (body: AssetReportBody) => post<AssetRequestRow>('/assets/requests', body),
    /** The stock check's tick: still with me. */
    stillWithMe: (id: string) => post<{ success: boolean }>(`/assets/${id}/still-with-me`),
    /** asset.manage: the requests — open, or with the last 90 days' answered ones. */
    requests: (all = false) =>
      apiFull<{ data: AssetRequestRow[]; open: number; checkMonths: number }>('GET', `/assets/requests${all ? '?status=ALL' : ''}`),
    acceptRequest: (id: string, body: { linkAssetId: string; reply?: string | null } | { create: Record<string, unknown>; reply?: string | null }) =>
      postFull<{ data: AssetRequestRow; warnings: string[] }>(`/assets/requests/${id}/accept`, body),
    refuseRequest: (id: string, reply: string) => post<AssetRequestRow>(`/assets/requests/${id}/refuse`, { reply }),
    doneRequest: (id: string, body: { reply?: string | null; conditionIn?: string; openRepair?: boolean; vendor?: string | null }) =>
      post<AssetRequestRow>(`/assets/requests/${id}/done`, body),
    checkSettings: () => apiFull<{ months: number; current: { startDay: string } | null }>('GET', '/assets/check-settings'),
    setCheckMonths: (months: number) => patch<{ months: number }>('/assets/check-settings', { months }),

    /**
     * Small items, counted not stickered (small items and scan plan). Anyone
     * signed in reads them and takes / puts back for themselves; the rest is
     * asset.manage.
     */
    small: {
      list: (archived = false) =>
        apiFull<{ data: StockItemRow[]; canManage: boolean; limits: { qty: number; name: number; note: number } }>(
          'GET',
          `/assets/small${archived ? '?archived=1' : ''}`,
        ),
      get: (id: string) =>
        apiFull<{ data: StockItemDetail; canManage: boolean; limits: { qty: number; note: number } }>('GET', `/assets/small/${id}`),
      take: (id: string, qty: number, note?: string | null) => post<StockItemRow>(`/assets/small/${id}/take`, { qty, note }),
      putBack: (id: string, qty: number, note?: string | null) => post<StockItemRow>(`/assets/small/${id}/put-back`, { qty, note }),
      create: (body: StockItemInput & { onHand?: number }) => post<StockItemRow>('/assets/small', body),
      update: (id: string, body: Partial<StockItemInput> & { archived?: boolean }) => patch<StockItemRow>(`/assets/small/${id}`, body),
      add: (id: string, qty: number, note?: string | null) => post<StockItemRow>(`/assets/small/${id}/add`, { qty, note }),
      count: (id: string, onHand: number, note: string) => post<StockItemRow>(`/assets/small/${id}/count`, { onHand, note }),
      record: (id: string, body: { userId: string; kind: 'TAKE' | 'PUT_BACK' | 'LOST'; qty: number; note?: string | null }) =>
        post<StockItemRow>(`/assets/small/${id}/record`, body),
    },
  },

  notifications: {
    /** `total` is every alert this person may see; the feed itself is capped. */
    list: () =>
      get<{ notifications: AppNotification[]; unreadCount: number; total: number }>('/notifications'),
    markRead: (id: string) => patch(`/notifications/${id}/read`),
    markAllRead: () => patch('/notifications/read-all'),
  },

  /**
   * Departments, as records (Departments Plan 1). Anybody can read the list;
   * only `setup.admin` changes it. Never deleted — merged or archived.
   */
  departments: {
    list: (opts: { includeArchived?: boolean; withPeople?: boolean } = {}) => {
      const q = new URLSearchParams();
      if (opts.includeArchived) q.set('includeArchived', '1');
      if (opts.withPeople) q.set('withPeople', '1');
      return get<{
        success: boolean;
        departments: Department[];
        unplaced?: DepartmentPerson[];
        /** Department head access, but no department to lead — they still see everybody. */
        headsLeadingNothing?: { id: string; name: string }[];
      }>(
        `/departments${q.size ? `?${q}` : ''}`,
      );
    },
    create: (name: string) => post<{ success: boolean; department: { id: string; name: string } }>('/departments', { name }),
    update: (id: string, body: { name?: string; headId?: string | null; sortOrder?: number }) =>
      patch(`/departments/${id}`, body),
    merge: (id: string, intoId: string) =>
      post<{ success: boolean; moved: number; alsoMoved: number; tasksMoved: number }>(`/departments/${id}/merge`, { intoId }),
    archive: (id: string) => post<{ success: boolean }>(`/departments/${id}/archive`),
    restore: (id: string) => post<{ success: boolean }>(`/departments/${id}/restore`),
    movePeople: (userIds: string[], departmentId: string) =>
      post<{ success: boolean; moved: number }>('/departments/move-people', { userIds, departmentId }),
    /** My Department: the header, People cards, Needs attention and the team's gear. Head or Management only. */
    overview: (id: string) => get<DepartmentOverview>(`/departments/${id}/overview`),
    /** My Department → Work: client work by client then retainer or project, and internal projects. */
    work: (id: string) => get<DepartmentWork>(`/departments/${id}/work`),
  },

  /** The Monday brief: last week, what needs action, what is coming, the risks, the team. */
  brief: {
    /** The current brief, or — with a Monday — that past week's scoreboard and summary. */
    monday: (week?: string) => get<MondayBrief>(`/brief/monday${week ? `?week=${week}` : ''}`),
    /** What is behind one number on the scoreboard, for that number's week. */
    details: (metric: BriefMetric, week: string) =>
      get<BriefDetails>(`/brief/monday/details?metric=${metric}&week=${week}`),
    /** Write this week's summary again. Refused (429) within ten minutes of the last one. */
    writeSummary: () => post<{ success: boolean; summary: NonNullable<MondayBrief['summary']> }>('/brief/monday/summary'),
  },

  /** The Founder page: how the business is doing over the last 12 months and this one. Management with the switch only. */
  founder: {
    /** Held ten minutes on the server; `refresh` works it out again (at most once a minute). */
    get: (refresh?: boolean) => get<FounderStats>(`/founder${refresh ? '?refresh=1' : ''}`),
  },

  /** Who is using Flowzen. */
  usage: {
    /** "I am looking at this screen" — fire and forget; the server keeps only the screen's name. */
    view: (path: string) => post<void>('/usage/view', { path }),
    /** Management only. */
    summary: (days: 7 | 30) => get<UsageSummary>(`/usage/summary?days=${days}`),
    /**
     * Management only (Ease Plan 3): each screen, how many people opened it
     * in the last 30 days out of how many can open it. Counts, never names.
     * Opening it closes this month's "Usage review is ready" bell.
     */
    screens: () => get<UsageScreens>('/usage/screens'),
    /** Management only: what the AI was used for this month, by whom, and about what it cost. */
    ai: (month?: string) => get<AiUsageReport>(`/usage/ai${month ? `?month=${encodeURIComponent(month)}` : ''}`),
  },

  /** "Something confusing? Tell us" (Ease Plan 3). Sending is anybody's; reading and handling, Management's. */
  feedback: {
    send: (body: { message: string; path: string; device: 'PHONE' | 'DESKTOP' }) =>
      post<{ success: boolean; id: string }>('/feedback', body),
    list: () => get<{ success: boolean; notes: FeedbackNote[] }>('/feedback'),
    update: (id: string, body: { status: FeedbackStatus; note?: string | null }) =>
      patch<{ success: boolean; note: Pick<FeedbackNote, 'id' | 'status' | 'note' | 'handledAt' | 'handledBy'> }>(`/feedback/${id}`, body),
  },

  /** Your own Google Calendar connection — optional, and only ever yours. */
  google: {
    status: () =>
      get<{
        success: boolean;
        /** The server has keys and an admin switched it on. */
        enabled: boolean;
        connected: boolean;
        googleEmail: string | null;
        status: 'ACTIVE' | 'NEEDS_RECONNECT' | null;
        lastSyncedAt: string | null;
      }>('/google/status'),
    /** Google's consent is a page, so this is where the browser goes — not a fetch. */
    connectUrl: () => `${API_URL}/google/connect`,
    disconnect: () => post<{ success: boolean }>('/google/disconnect'),
  },

  /** Profile → Phone notifications: this person's devices and switches. */
  push: {
    /** On for this organisation, and the key a browser subscribes with. */
    config: () => get<{ success: boolean; enabled: boolean; publicKey: string | null }>('/push/config'),
    subscribe: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
      post<{ success: boolean; device: PushDevice }>('/push/subscribe', sub),
    devices: () => get<{ success: boolean; devices: PushDevice[] }>('/push/subscriptions'),
    removeDevice: (id: string) => del<{ success: boolean }>(`/push/subscriptions/${id}`),
    preferences: () => get<{ success: boolean; preferences: PushPreferences }>('/push/preferences'),
    setPreferences: (prefs: Partial<PushPreferences>) =>
      put<{ success: boolean; preferences: PushPreferences }>('/push/preferences', prefs),
    test: () => post<{ success: boolean; devices: number }>('/push/test'),
    /** Setup → Notifications (Management): the keys, the phones, the last seven days. */
    health: () => get<{ success: boolean; health: PushHealth }>('/push/health'),
  },

  /** Settings → API: the switch, and making, changing and revoking API keys (setup.admin). */
  credentials: {
    status: () => getFull<{ success: boolean; keyConfigured: boolean; keyMatches: boolean | null }>('/credentials/status'),
    list: (params: { scope?: CredentialScope; companyId?: string; q?: string } = {}) =>
      getFull<{ success: boolean; credentials: CredentialRow[]; companies: { id: string; name: string }[] }>(
        `/credentials?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v)) as Record<string, string>)}`,
      ),
    deleted: () => getFull<{ success: boolean; credentials: CredentialRow[] }>('/credentials/deleted'),
    log: (userId?: string) =>
      getFull<{ success: boolean; entries: CredentialLogEntry[]; people: { id: string; name: string; active: boolean }[] }>(
        `/credentials/log${userId ? `?userId=${encodeURIComponent(userId)}` : ''}`,
      ),
    logFor: (id: string) => getFull<{ success: boolean; entries: CredentialLogEntry[] }>(`/credentials/${id}/log`),
    /** The password and notes, once, logged as a show or a copy. */
    reveal: (id: string, purpose: 'show' | 'copy') => postFull<{ success: boolean; password: string; notes: string | null }>(`/credentials/${id}/reveal`, { purpose }),
    create: (body: CredentialBody & { password: string }) => postFull<{ success: boolean; credential: CredentialRow }>('/credentials', body),
    update: (id: string, body: Partial<CredentialBody>) => patchFull<{ success: boolean; credential: CredentialRow }>(`/credentials/${id}`, body),
    delete: (id: string) => del(`/credentials/${id}`),
    restore: (id: string) => postFull<{ success: boolean; credential: CredentialRow }>(`/credentials/${id}/restore`),
    generate: () => getFull<{ success: boolean; password: string }>('/credentials/generate'),
    import: (body: { csv: string; mapping?: Partial<Record<CredentialImportField, string | null>>; clientChoices?: Record<string, string>; dryRun: boolean }) =>
      postFull<CredentialImportResult & { success: boolean }>('/credentials/import', body),
    /** The count on a client's page — Management only, like everything else here. */
    countFor: (companyId: string) => getFull<{ success: boolean; count: number }>(`/companies/${companyId}/credentials/count`),
  },

  subscriptions: {
    view: () => getFull<SubscriptionsView & { success: boolean }>('/subscriptions'),
    /** Upload one invoice; Flowzen keeps the file and reads it. Nothing is saved until `save`. */
    read: (file: File) => {
      const form = new FormData();
      form.append('file', file, file.name);
      return uploadForm<SubscriptionReadResult & { success: boolean }>('/subscriptions/invoices/read', form);
    },
    save: (body: SubscriptionInvoiceBody & { fileId: string; extracted?: SubscriptionReadFields | null; stopRecurringCostId?: string }) =>
      postFull<{ success: boolean; invoice: { id: string; platformId: string; platformName: string; inr: number; estimated: boolean }; stoppedRecurring: string | null }>(
        '/subscriptions/invoices',
        body,
      ),
    updateInvoice: (id: string, body: Partial<SubscriptionInvoiceBody>) =>
      patchFull<{ success: boolean; invoice: { id: string; inr: number; estimated: boolean } }>(`/subscriptions/invoices/${id}`, body),
    deleteInvoice: (id: string) => del(`/subscriptions/invoices/${id}`),
    platform: (id: string) => getFull<SubscriptionPlatformDetail & { success: boolean }>(`/subscriptions/${id}`),
    updatePlatform: (id: string, body: { name?: string; status?: 'ACTIVE' | 'CANCELLED'; notes?: string | null }) =>
      patchFull<{ success: boolean; platform: SubscriptionPlatformDetail['platform'] }>(`/subscriptions/${id}`, body),
    /** For a plain link: the browser downloads it with its cookie. */
    exportUrl: () => fileUrl('/subscriptions/export.csv'),
    /** The invoice file, for opening in a new tab — Management only, like the data. */
    fileHref: (fileId: string) => fileUrl(`/files/${fileId}`),
  },

  oauth: {
    /** What the consent screen shows. A 400 carries `data: { fatal, redirectTo }` — see the page. */
    authorizeInfo: (params: OAuthAuthorizeParams) => get<OAuthAuthorizeInfo>(`/oauth/authorize?${new URLSearchParams(params as Record<string, string>)}`),
    decide: (body: { decision: 'allow' | 'deny'; scopes: string[]; params: OAuthAuthorizeParams }) =>
      post<{ success: boolean; redirectTo: string }>('/oauth/authorize', body),
    grants: () => getFull<ConnectedAppsPage>('/oauth/grants'),
    revokeGrant: (id: string) => postFull<{ success: boolean; grant: ConnectedApp }>(`/oauth/grants/${id}/revoke`),
    grantUsage: (id: string) => getFull<{ success: boolean; calls: ApiKeyCall[] }>(`/oauth/grants/${id}/usage`),
  },

  apiKeys: {
    list: () => get<ApiKeysPage>('/api-keys'),
    setEnabled: (enabled: boolean) => patch<{ success: boolean; enabled: boolean }>('/api-keys/settings', { enabled }),
    /** The answer carries the whole key, once. */
    create: (body: { name: string; scopes: string[]; expiry: string }) =>
      post<{ success: boolean; key: string; apiKey: ApiKeyRow }>('/api-keys', body),
    update: (id: string, body: { name?: string; scopes?: string[] }) =>
      patch<{ success: boolean; apiKey: ApiKeyRow }>(`/api-keys/${id}`, body),
    revoke: (id: string) => post<{ success: boolean; apiKey: ApiKeyRow }>(`/api-keys/${id}/revoke`),
    usage: (id: string) => get<{ success: boolean; calls: ApiKeyCall[] }>(`/api-keys/${id}/usage`),
  },

  /** Settings → API → Webhooks (API Plan 3). Management only. */
  webhooks: {
    list: () => get<{ success: boolean; webhooks: WebhookRow[]; events: WebhookEventInfo[]; max: number; apiEnabled: boolean }>('/webhooks'),
    /** The answer carries the signing secret, once. */
    create: (body: { name: string; url: string; format: 'JSON' | 'SLACK'; events: string[] }) =>
      post<{ success: boolean; webhook: WebhookRow; secret: string }>('/webhooks', body),
    update: (id: string, body: { name?: string; url?: string; format?: 'JSON' | 'SLACK'; events?: string[]; active?: boolean }) =>
      patch<{ success: boolean; webhook: WebhookRow }>(`/webhooks/${id}`, body),
    remove: (id: string) => del<{ success: boolean }>(`/webhooks/${id}`),
    test: (id: string) => post<{ success: boolean; ok: boolean; statusCode: number | null; error: string | null }>(`/webhooks/${id}/test`),
    deliveries: (id: string) => get<{ success: boolean; deliveries: WebhookDeliveryRow[] }>(`/webhooks/${id}/deliveries`),
  },

  calendar: {
    /** At most 62 days at a time; layers this person cannot see come back empty. */
    get: (params: { from: string; to: string; layers: string[]; person?: string; departmentId?: string; onlyDepartment?: string }) => {
      const q = new URLSearchParams({ from: params.from, to: params.to, layers: params.layers.join(',') });
      if (params.person) q.set('person', params.person);
      if (params.departmentId) q.set('departmentId', params.departmentId);
      // My Department: team tasks, meetings and Google busy time, all narrowed to its people.
      if (params.onlyDepartment) q.set('onlyDepartment', params.onlyDepartment);
      return get<CalendarResponse>(`/calendar?${q}`);
    },
    /** What the event form offers: clients (projects, retainers, contacts) and pickable gear. */
    eventOptions: () => get<CalendarEventOptions>('/calendar/event-options'),
    /** Warnings for a window, saving nothing — the live box in the form. */
    clashes: (body: {
      startsAt: string;
      endsAt: string;
      allDay: boolean;
      assetIds: string[];
      attendeeIds: string[];
      excludeEventId?: string | null;
    }) => post<{ success: boolean; clashes: CalendarClash[] }>('/calendar/clashes', body),
    event: (id: string) => get<CalendarEventResponse>(`/calendar/events/${id}`),
    createEvent: (body: CalendarEventInput) =>
      post<{ success: boolean; event: { id: string }; clashes: CalendarClash[] }>('/calendar/events', body),
    updateEvent: (id: string, body: Partial<CalendarEventInput>) =>
      patch<{ success: boolean; event: { id: string }; clashes: CalendarClash[] }>(`/calendar/events/${id}`, body),
    deleteEvent: (id: string) => del<{ success: boolean }>(`/calendar/events/${id}`),
  },

};

/** GET /usage/summary — see services/usageSummary on the API. */
/** One open alert, as a row on the brief: client, what, amount, who to ask. */
export type BriefAlertRow = {
  alertId: string;
  rule: string;
  title: string;
  clientName: string | null;
  amount?: number;
  ownerName?: string;
  flaggedDaysAgo: number;
  severity: 'HIGH' | 'MED' | 'LOW';
  /** Null when the reader cannot open the screen it would lead to. */
  link: string | null;
};

type WeekPair<T> = { last: T; before: T };

export type TrendPoint = { weekStart: string; value: number | null };

export type BriefTeamRow = {
  /** Null for people not yet placed in a department. */
  departmentId: string | null;
  dept: string;
  active: number;
  overdue: number;
  dueThisWeek: number;
  doneLastWeek: number;
  waitingOnClient: number;
  overAllocatedPeople: number;
  /** The same open work split so no task is counted twice — what the stacked bar draws. */
  segments: { overdue: number; onTrack: number; waitingOnClient: number };
};

export type BriefComingUp = {
  events: {
    id: string;
    kind: 'SHOOT' | 'MEETING';
    title: string;
    when: string;
    startsAt: string;
    endsAt: string;
    location: string | null;
    clientName: string | null;
    people: string[];
    link: string | null;
  }[];
  invoicesDue: { id: string; clientName: string; number: string; balance: number; dueAt: string; link: string | null }[];
  projectsEnding: { id: string; name: string; clientName: string; ownerName: string; endDate: string; link: string | null }[];
  renewals: {
    alertId: string;
    clientName: string;
    renewalDate: string | null;
    monthlyValue: number;
    ownerName?: string;
    link: string | null;
  }[];
};

/**
 * The Monday brief. On a past week only the scoreboard, its trends and that
 * week's summary are given — the rest describes now, and comes back null.
 */
export type MondayBrief = {
  success: boolean;
  generatedAt: string;
  timezone: string;
  currency: string;
  weeks: {
    last: { from: string; to: string };
    before: { from: string; to: string };
    weekStart: string;
    today?: string;
    comingUntil?: string;
    /** This week, Monday to Sunday, for the timeline. */
    days?: { day: string; working: boolean }[];
  };
  /** Which week is shown, and how far the switcher may go. */
  week: { shown: string; current: boolean; latest: string; earliest: string };
  scoreboard: {
    cashCollected: WeekPair<number>;
    invoiced: WeekPair<{ amount: number; count: number }>;
    dealsWon: WeekPair<{ count: number; value: number }>;
    proposalsSent: WeekPair<number>;
    tasksDone: WeekPair<{ count: number; onTime: number }>;
  };
  /** Each figure for the 8 weeks ending at the shown one. */
  trends: {
    cashCollected: TrendPoint[];
    invoiced: TrendPoint[];
    dealsWon: TrendPoint[];
    proposalsSent: TrendPoint[];
    tasksDone: TrendPoint[];
  };
  needsAction: { group: string; items: BriefAlertRow[] }[] | null;
  risks: { group: string; items: BriefAlertRow[] }[] | null;
  comingUp: BriefComingUp | null;
  team: BriefTeamRow[] | null;
  summary: {
    text: string;
    generatedAt: string;
    model: string | null;
    /** This week only: a count the snapshot quoted has since moved in the live lists. */
    numbersChanged?: boolean;
  } | null;
  aiConfigured: boolean;
  /** Management only, current week only. */
  notUsingFlowzen: {
    title: string;
    from: string;
    to: string;
    people: { id: string; name: string; lastActiveAt: string | null; lastActive: string | null }[];
    line: string;
  } | null;
};

export type BriefMetric = 'cash' | 'invoiced' | 'deals' | 'proposals' | 'tasks';

export type BriefDetails = {
  success: boolean;
  metric: BriefMetric;
  week: { from: string; to: string };
  more: boolean;
  rows: (
    | { id: string; date: string; clientName: string; number: string; amount: number; link: string | null }
    | { id: string; date: string | null; clientName: string; value: number; ownerName?: string; version?: number; link: string | null }
    | { departmentId: string | null; dept: string; done: number; onTime: number }
  )[];
  /** Tasks only: the tile's own number, each task counted once. */
  total?: { done: number; onTime: number };
};

/** A department: what every person points at, by id. */
export type Department = {
  id: string;
  name: string;
  headId: string | null;
  headName: string | null;
  sortOrder: number;
  archived: boolean;
  /** Active people in it — main members and those who also work here (Departments Plan 5). */
  peopleCount: number;
  /** Of `peopleCount`, how many work here as an extra. */
  alsoCount?: number;
  /** With `withPeople`: who is in it. */
  people?: DepartmentPerson[];
};
export type DepartmentPerson = {
  id: string;
  name: string;
  designation: string | null;
  preset: string;
  /** False for somebody who also works here, with another department as their main one. */
  main?: boolean;
  /** Their main department's name — for "main: Design". */
  mainDepartment?: string | null;
};

/** Retainer health plan: a client's month, as somebody judged it. */
export type ClientHealth = 'GREEN' | 'AMBER' | 'RED';

/** One thing a retainer promises each month ("Posts", 12). */
export type RetainerDeliverable = { id: string; name: string; perMonth: number; sortOrder: number; archivedAt?: string | null };

/** Promised vs delivered for one deliverable in one month. */
export type DeliverableSummary = {
  deliverableId: string;
  name: string;
  archived: boolean;
  promised: number;
  done: number;
  adjusted: number;
  delivered: number;
  short: boolean;
  tasks: { id: string; title: string; qty: number }[];
  adjustments: { id: string; delta: number; reason: string; createdAt: string; createdBy: { id: string; name: string } | null }[];
};

/** Setup → Notifications (Notifications Plan 1). Never a key, an endpoint or a push's text. */
export type PushHealth = {
  keys: { ok: boolean; missing: boolean; problem: string | null };
  switchedOn: boolean;
  phones: { devices: number; peopleWithDevice: number; activePeople: number };
  lastDays: {
    days: number;
    queued: number;
    sent: number;
    failed: number;
    waiting: number;
    notSent: number;
    topErrors: { message: string; count: number }[];
  };
};

/** A task's department (Departments Plan 5), kept when archived — "Video (archived)". */
export type TaskDepartment = { id: string; name: string; archivedAt?: string | null };

/**
 * Whose people the caller manages (Departments Plan 3). `all` for Management,
 * for anybody without Team work, and for a Head who leads no department yet.
 */
/** The task a person said they are working on now. No time goes with it. */
export type MyFocus = { id: string; title: string; status: string };

/** The counts on a Board row — each a list of task ids, so a count opens its tasks. */
export type TeamBoardList = 'open' | 'dueThisWeek' | 'overdue' | 'waiting' | 'doneThisWeek';

/**
 * Where the last hand-made task was filed, as the new-task pickers offer it —
 * a client's job (its key is the picker's option key) or an internal project,
 * `internalProjectId: null` being "No project". `name` is for a toast:
 * the client, or the internal project, or "Internal".
 */
export type RememberedTarget =
  | { scope: 'INTERNAL'; internalProjectId: string | null; name: string }
  | {
      scope: 'CLIENT';
      companyId: string;
      name: string;
      key: string;
      label: string;
      workType: 'RETAINER' | 'PROJECT';
      monthCardId?: string;
      retainerProjectId?: string;
      projectId?: string;
      month?: string;
    };

/** GET /tasks/my/last-choices — `target` is null once that work is closed. */
export type LastTaskChoices = { taskType: string | null; target: RememberedTarget | null };

export type TeamBoardReason = 'OVERDUE' | 'WAITING_LONG' | 'URGENT_NOT_STARTED';

export type TeamBoard = {
  success: boolean;
  /** The studio's today, and this week Monday to Sunday — "2026-10-14". */
  today: string;
  week: { from: string; to: string };
  people: {
    id: string;
    name: string;
    designation: string | null;
    departmentId: string | null;
    department: string | null;
    nowTaskId: string | null;
    nextUpTaskId: string | null;
    lists: Record<TeamBoardList, string[]>;
  }[];
  /** Every task any row points at, ready for the task drawer. */
  tasks: Record<
    string,
    {
      id: string;
      title: string;
      status: string;
      priority: string;
      dueDate: string;
      dueTime?: string | null;
      waitingOn?: 'CLIENT' | 'ANOTHER_PERSON' | null;
      waitingSince?: string | null;
      completedAt?: string | null;
      /** Which department it is for (Departments Plan 5). */
      department?: { id: string; name: string; archivedAt?: string | null } | null;
      clientName: string;
      projectName: string | null;
      monthCardMonth: string | null;
      assignees: { id: string; name: string; designation: string | null }[];
      overdue: boolean;
      [key: string]: unknown;
    }
  >;
  attention: { taskId: string; reasons: TeamBoardReason[] }[];
};

/** What My Department lists as needing a look, besides the Board's own task reasons. */
export type DepartmentAttention =
  | { kind: 'TASK'; taskId: string; reasons: TeamBoardReason[] }
  | {
      kind: 'GEAR_OVERDUE';
      assetId: string;
      tag: string;
      name: string;
      holder: { id: string; name: string };
      dueAt: string | null;
      daysOverdue: number;
    }
  | { kind: 'TIME_SPLIT'; month: string; people: { id: string; name: string }[] };

/** A piece of gear somebody in the department is holding. */
export type DepartmentGear = {
  id: string;
  tag: string;
  name: string;
  category: string;
  holderId: string;
  /** CUSTODY: held long-term. BOOKING: out with a date it is due back. */
  kind: 'CUSTODY' | 'BOOKING';
  dueAt: string | null;
  overdue: boolean;
  daysOverdue: number;
};

export type DepartmentEventTime = { allDay: boolean; time: string | null; endTime: string | null };

export type DepartmentOverview = {
  success: boolean;
  department: { id: string; name: string; headId: string | null; headName: string | null; peopleCount: number };
  today: string;
  week: { from: string; to: string };
  /** "2026-10" — the month the Time split is for. */
  month: string;
  people: (TeamBoard['people'][number] & {
    phone: string | null;
    email: string;
    todayEvents: ({ id: string; kind: string; title: string; location: string | null } & DepartmentEventTime)[];
    gear: DepartmentGear[];
  })[];
  tasks: TeamBoard['tasks'];
  attention: DepartmentAttention[];
  equipment: {
    held: DepartmentGear[];
    /** Gear set aside for the team's coming meetings and shoots, with the register's clash warnings. */
    reserved: ({
      eventId: string;
      title: string;
      kind: string;
      day: string;
      people: { id: string; name: string }[];
      assets: { id: string; tag: string; name: string }[];
      clashes: CalendarClash[];
    } & DepartmentEventTime)[];
  };
};

export type DepartmentWork = {
  success: boolean;
  department: DepartmentOverview['department'];
  today: string;
  clients: {
    id: string;
    name: string;
    href: string;
    items: {
      kind: 'RETAINER' | 'PROJECT';
      id: string;
      name: string;
      href: string;
      people: { id: string; name: string }[];
      open: number;
      overdue: number;
      nextDeadline: { taskId: string; title: string; dueDate: string } | null;
    }[];
  }[];
  internalProjects: {
    id: string;
    name: string;
    href: string;
    owner: { id: string; name: string } | null;
    targetDate: string | null;
    people: { id: string; name: string }[];
    /** Null with no tasks yet — not a 0% that reads as stuck. */
    percentDone: number | null;
    /** Days to the target; negative once past. Null with no target. */
    daysLeft: number | null;
    pastTarget: boolean;
    open: number;
    overdue: number;
  }[];
};

export type TeamScope =
  | { all: true }
  | { all: false; departments: { id: string; name: string; peopleCount: number }[] };

/** One line of Settings → Usage → AI: a total of requests and tokens, and their estimated cost. */
export type AiUsageTotals = {
  questions: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Estimated US dollars; null when no prices are set. */
  cost: number | null;
};

export type AiFeature = 'ZEN' | 'PROPOSAL_WRITER' | 'BRIEF_SUMMARY';

export type AiUsageReport = {
  success: boolean;
  month: string;
  /** Months with any use, newest first; this month is always there. */
  months: string[];
  priced: boolean;
  prices: { inputPerMillion: number; outputPerMillion: number } | null;
  limit: number | null;
  models: string[];
  total: AiUsageTotals;
  features: (AiUsageTotals & { feature: AiFeature })[];
  people: (AiUsageTotals & {
    /** Null for what nobody asked for (the brief summary). */
    userId: string | null;
    name: string;
    zenQuestions: number;
    /** The limit they are held to; null for Management and when there is none. */
    zenLimit: number | null;
  })[];
};

export type UsageSummary = {
  success: boolean;
  days: number;
  period: { from: string; to: string; workingDays: number };
  today: string;
  activeToday: number;
  activeInPeriod: number;
  totalPeople: number;
  perDay: { day: string; activePeople: number }[];
  people: {
    user: { id: string; name: string; dept: string; departmentId: string | null };
    lastActiveAt: string | null;
    daysActive: number;
    changes: number;
    topScreens: string[];
    inactiveWorkingDays: number | null;
    /** Getting started (Ease Plan 2): "3 of 5", and the required steps still missing. */
    gettingStarted: { done: number; total: number; missing: GettingStartedStep[] } | null;
  }[];
};

export type FeedbackStatus = 'NEW' | 'SEEN' | 'DONE';

/** One "Something confusing? Tell us" note, as Setup → Feedback lists it. */
export type FeedbackNote = {
  id: string;
  message: string;
  path: string;
  /** The screen's name ("Money"), or null for a page it has no name for. */
  screen: string | null;
  device: 'PHONE' | 'DESKTOP';
  status: FeedbackStatus;
  note: string | null;
  createdAt: string;
  handledAt: string | null;
  /** `dept` is the sender's department, or null when they have none. */
  from: { id: string; name: string; dept: string | null };
  handledBy: { id: string; name: string } | null;
};

/** GET /usage/screens — the monthly usage review. */
export type UsageScreens = {
  success: boolean;
  /** The 30 days counted, as studio days ("2026-10-20" to "2026-11-18"). */
  from: string;
  to: string;
  days: number;
  screens: {
    key: string;
    label: string;
    openedBy: number;
    canOpen: number;
    flag: 'NOBODY' | 'UNDER_A_THIRD' | null;
  }[];
};

/** The Getting started steps, in the card's order. `google` is optional and only on a server with Google set up. */
export type GettingStartedStep = 'phone' | 'phoneApp' | 'firstTask' | 'finishTask' | 'howItWorks' | 'google';

export type GettingStarted = {
  hidden: boolean;
  steps: { key: GettingStartedStep; done: boolean; optional?: true }[];
  done: number;
  total: number;
  complete: boolean;
};

export type CalendarLayer = 'mine' | 'team' | 'events' | 'google' | 'money' | 'sales' | 'work' | 'equipment' | 'holidays';

/** One dated thing on the calendar — see routes/calendar.ts on the API. */
export type CalendarItem = {
  id: string;
  layer: CalendarLayer;
  kind: string;
  title: string;
  /** The organisation's calendar day, YYYY-MM-DD. */
  date: string;
  /** HH:MM, only when the record has one. */
  time?: string;
  allDay: boolean;
  link: string | null;
  draggable: boolean;
  overdue?: boolean;
  done?: boolean;
  taskId?: string;
  dueTime?: string | null;
  /** Meetings and shoots: where it ends (all-day: the day after, exclusive). */
  endDate?: string;
  endTime?: string;
  eventId?: string;
  eventKind?: CalendarEventKind;
  /** The viewer is one of its people. */
  isMine?: boolean;
  /** "Just me" shows it: the viewer is on it, or booked it (QA19 fixes plan, F05). */
  justMe?: boolean;
  /** Booked by the viewer, who is not on it — shown as "Booked by you". */
  bookedByYou?: boolean;
  bookedBy?: string;
  location?: string | null;
};

export type CalendarEventKind = 'MEETING' | 'SHOOT' | 'OTHER';

/** What the event form sends. Times are the studio's wall clock; all day, the end is the last day. */
export type CalendarEventInput = {
  kind: CalendarEventKind;
  title: string;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  location?: string | null;
  notes?: string | null;
  attendeeIds: string[];
  companyId?: string | null;
  projectId?: string | null;
  retainerId?: string | null;
  contactIds: string[];
  assetIds: string[];
};

/** Something in the way. A warning — never a refusal. */
export type CalendarClash = {
  kind: 'reserved' | 'out' | 'assigned' | 'repair' | 'person';
  subject: string;
  message: string;
  assetId?: string;
  userId?: string;
};

export type CalendarEventOptions = {
  success: boolean;
  companies: {
    id: string;
    name: string;
    /** PROSPECT, CLIENT or PAST — a meeting can be with any of them. */
    status: string;
    projects: { id: string; name: string }[];
    retainers: { id: string; name: string }[];
    contacts: { id: string; name: string }[];
  }[];
  assets: { id: string; tag: string; name: string; status: string }[];
};

export type CalendarEventDetail = {
  id: string;
  kind: CalendarEventKind;
  title: string;
  allDay: boolean;
  startsAt: string;
  endsAt: string;
  when: string;
  location: string | null;
  notes: string | null;
  company: { id: string; name: string; status: string } | null;
  project: { id: string; name: string } | null;
  retainer: { id: string; name: string } | null;
  createdBy: { id: string; name: string };
  attendees: { id: string; name: string }[];
  /** Phone and email only for people who can open the client book. */
  contacts: { id: string; name: string; phone?: string | null; email?: string | null }[];
  gear: { assetId: string; tag: string; name: string; status: string; statusLine: string; checkoutHref: string | null }[];
  isPast: boolean;
};

export type CalendarEventResponse = {
  success: boolean;
  event: CalendarEventDetail;
  clashes: CalendarClash[];
  history: { at: string; text: string }[];
  canEdit: boolean;
};

export type CalendarResponse = {
  success: boolean;
  items: CalendarItem[];
  /** The layers this person may see at all. */
  available: CalendarLayer[];
  /** 0 = Sunday … 6 = Saturday. */
  workingDays: number[];
  timezone: string;
  today: string;
  /** The caller's own Google connection has stopped working. */
  googleNeedsReconnect?: boolean;
};

// ── Formatting ───────────────────────────────────────────────────────────────

/**
 * Format money for display.
 *
 * Takes the string the server sent. The conversion to a number happens only at
 * the very last moment, for `Intl`, and never round-trips back into a stored
 * value.
 */
export const formatMoney = (
  amount: string | number | null | undefined,
  currency = 'INR',
  locale = 'en-IN',
): string => {
  if (amount === null || amount === undefined || amount === '') return '—';
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(Number(amount));
};

/** What a stage change on an open deal carries: what happens next, and by when. */
export type NextStepBody = { nextStep?: string | null; nextStepDate?: string | null };

/** A logged touch: how, what was said, and the next step. */
export type TouchBody = {
  channel: 'CALL' | 'WHATSAPP' | 'EMAIL' | 'MEETING' | 'OTHER';
  note: string;
  /** Optional. Left out, it stays as it was; null clears it. */
  nextStep?: string | null;
  nextStepDate?: string | null;
};

export interface FollowUpItem {
  kind: 'DEAL' | 'LEAD';
  id: string;
  name: string;
  nextStep: string | null;
  date: string;
  overdue: boolean;
  dueToday: boolean;
  link: string;
}

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

type MoneySplit = { amount: number; count: number; retainers: number; projects: number; other: number };

/** GET /money/summary — every figure includes GST. */
export interface MoneySummary {
  success: boolean;
  period: { from: string; to: string };
  today: string;
  includesGst: true;
  /** Raised in the period, cancelled ones left out. */
  billed: MoneySplit & { gst: number; gstUnknownCount: number };
  /** Payments received in the period. */
  collected: MoneySplit;
  /** Owed today, on every invoice — a balance, not a flow. */
  outstanding: MoneySplit;
  /** Of that, past due. */
  overdue: { amount: number; count: number };
}

/** GET /money/profit — one month. Revenue before GST; costs as paid. */
export interface CompanyProfit {
  success: boolean;
  month: string;
  revenue: { retainers: number; projects: number; total: number; includesGst: false };
  directCost: { retainers: number; projects: number; other: number; total: number };
  peopleCost: { total: number; people: number; withoutCost: number };
  overheads: { total: number; count: number; drafts: number; salaryLikeLeftOut: { count: number; amount: number } };
  profit: number;
  marginPercent: number | null;
  warnings: string[];
}

/** GET /money/milestones — a project milestone to bill or collect. */
export interface MilestoneToBill {
  id: string;
  label: string;
  percent: number;
  /** Before GST. */
  amount: number;
  status: 'PENDING' | 'PROFORMA_RAISED' | 'INVOICED';
  next: 'PROFORMA' | 'INVOICE' | 'PAYMENT';
  project: { id: string; name: string; status: string };
  company: { id: string; name: string };
  proforma: { id: string; number: string; status: string; amount: number; validTill: string } | null;
  invoice: {
    id: string;
    number: string;
    /** GST included. */
    amount: number;
    gstAmount: number | null;
    status: string;
    dueAt: string;
    balanceDue: number;
    state: string;
    isOverdue: boolean;
    partPaid: boolean;
  } | null;
}

/** Dates are rendered in the ORGANISATION's timezone, never the browser's (§3.11). */
export const formatDate = (
  value: string | Date | null | undefined,
  timezone = 'Asia/Kolkata',
  locale = 'en-IN',
  includeYear = false,
): string => {
  if (!value) return '—';
  return new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    day: 'numeric',
    month: 'short',
    ...(includeYear ? { year: 'numeric' } : {}),
  }).format(new Date(value));
};

/** What a company's status means, and what to do about it. */
export const COMPANY_STATUS: Record<CompanyStatus, { label: string; tone: string }> = {
  PROSPECT: { label: 'Prospect', tone: 'bg-subtle text-secondary border-border' },
  ACTIVE: { label: 'Active client', tone: 'bg-success-tint text-success border-success/30' },
  ONHOLD: { label: 'On hold', tone: 'bg-warning-tint text-warning-ink border-warning/30' },
  // A delivered project is a GOOD ending, so it is not styled as a loss (§3.2).
  PROJECT_COMPLETED: { label: 'Project completed', tone: 'bg-info-tint text-info border-info/30' },
  CHURNED: { label: 'Churned', tone: 'bg-danger-tint text-danger border-danger/30' },
};

/** One device that turned phone notifications on. */
export interface PushDevice {
  id: string;
  deviceLabel: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** So the Profile card can tell which row is the browser it is in. */
  endpoint: string;
}

/** The three kinds of phone notification, each its own switch. */
export interface PushPreferences {
  pushCalendar: boolean;
  pushTasks: boolean;
  pushBell: boolean;
  /** Notifications Plan 1: the morning "Your day". */
  pushYourDay: boolean;
  /** Due soon (two hours before a task's time) and overdue. */
  pushDueSoon: boolean;
  /** Tasks I gave that are finished. */
  pushFinished: boolean;
  /** Important (HIGH) alerts — offered to Management only. */
  pushImportant: boolean;
}

// ── Proposal documents (AI Proposal Builder, phase 1) ───────────────────────

export type ProposalSectionType =
  | 'COVER'
  | 'INTRO'
  | 'UNDERSTANDING'
  | 'SCOPE'
  | 'TIMELINE'
  | 'COMMERCIAL'
  | 'TERMS'
  | 'NEXT_STEPS'
  | 'CUSTOM';

export interface ProposalSection {
  id: string;
  type: ProposalSectionType;
  title: string;
  body: string;
  visible: boolean;
}

export type ProposalBilling = 'ONE_TIME' | 'MONTHLY';

/** A line as the Pricing tab edits it. */
export interface ProposalLineDraft {
  catalogItemId?: string | null;
  name: string;
  description?: string | null;
  billing: ProposalBilling;
  qty: number;
  unit?: string | null;
  unitRate: number;
  discountAmount?: number;
  discountTrade?: string | null;
  isPassthrough?: boolean;
  priceSource?: ProposalPriceSource;
}

/** Where a line's rate came from. */
export type ProposalPriceSource = 'USER' | 'VERSION' | 'CATALOG' | 'CLIENT_RATE' | 'HISTORY';

/** One part of how a one-time fee is paid. */
export interface MilestoneShare {
  label: string;
  percent: number;
}

/** An earlier final proposal's rate for the same service. */
export interface PriceSuggestion {
  rate: number;
  qty: number;
  unit: string | null;
  discount: number;
  client: string;
  ref: string;
  on: string | null;
}

export interface ClientRateRow {
  id: string;
  company: { id: string; name: string };
  service: { id: string; name: string; unit: string; billing: ProposalBilling };
  agreedRate: number;
  validFrom: string;
  validTo: string | null;
  note: string | null;
  approvedBy: string | null;
  active: boolean;
}

export interface ProposalCompareSide {
  id: string;
  n: number;
  ref: string;
  status: ProposalDocStatus;
  title: string | null;
  layout: ProposalLayout;
  sections: ProposalSection[];
}

export interface ProposalCompareLine {
  billing: ProposalBilling | 'PASSTHROUGH';
  qty: number;
  unit: string | null;
  unitRate: number;
  discountAmount: number;
  amount: number;
}

export interface ProposalCompare {
  success: boolean;
  a: ProposalCompareSide;
  b: ProposalCompareSide;
  price: {
    a: { monthly: number; oneTime: number; passthrough: number; discount: number };
    b: { monthly: number; oneTime: number; passthrough: number; discount: number };
    lines: { name: string; a: ProposalCompareLine | null; b: ProposalCompareLine | null }[];
  } | null;
}

export interface ProposalHandoff {
  success: boolean;
  kind: 'RETAINER' | 'PROJECT';
  company: { id: string; name: string };
  fromDocument: { id: string; ref: string } | null;
  /** Figures are null for anybody who cannot see deal values. */
  retainer: { monthlyValue: number | null; gstPercent: number; projects: string[] } | null;
  project: {
    name: string | null;
    quotedValue: number | null;
    gstPercent: number;
    milestones: { label: string; percent: number; amount: number | null }[] | null;
  } | null;
}

export interface ProposalPricedLine {
  name: string;
  description: string | null;
  billing: ProposalBilling;
  qty: number;
  unit: string | null;
  unitRate: number;
  gross: number;
  discountAmount: number;
  discountTrade: string | null;
  amount: number;
  isPassthrough: boolean;
}

export interface ProposalFeeGroup {
  lines: ProposalPricedLine[];
  gross: number;
  discount: number;
  subtotal: number;
  gstRatePercent: number;
  cgst: number;
  sgst: number;
  igst: number;
  totalTax: number;
  roundOff: number;
  total: number;
}

export interface ProposalPrice {
  monthly: ProposalFeeGroup;
  oneTime: ProposalFeeGroup;
  passthrough: { lines: ProposalPricedLine[]; total: number };
  supplyType: 'INTRA' | 'INTER';
  floor: { applies: boolean; vertical: string | null; floor: number; monthlyFee: number; passes: boolean };
  discountsWithoutTrade: string[];
}

export type ProposalDocStatus = 'DRAFT' | 'IN_REVIEW' | 'FINAL';

export type ProposalLayout = 'MINIMAL' | 'PREMIUM' | 'COMPACT';

export type AiChangeStatus = 'PENDING' | 'ACCEPTED' | 'DISCARDED';

export interface ProposalAiChange {
  id: string;
  sectionId: string | null;
  type: ProposalSectionType;
  title: string;
  before: string | null;
  after: string;
  status: AiChangeStatus;
}

export interface ProposalAiStagedLine {
  catalogItemId: string | null;
  name: string;
  description: string | null;
  billing: ProposalBilling;
  qty: number;
  unit: string | null;
  /** Null for anybody outside Management. */
  unitRate: number | null;
  rateFrom: 'YOU' | 'SERVICE_LIST' | null;
}

export type ProposalAiEntry =
  | { id: string; from: 'you'; text: string; at: string; by: string }
  | {
      id: string;
      from: 'ai';
      text: string;
      at: string;
      changes: ProposalAiChange[];
      lines?: { items: ProposalAiStagedLine[]; status: AiChangeStatus };
    };

export interface ProposalDoc {
  id: string;
  proposalId: string;
  n: number;
  ref: string;
  status: ProposalDocStatus;
  layout: ProposalLayout;
  title: string | null;
  sections: ProposalSection[];
  revisionNote: string | null;
  basedOnN: number | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  finalisedAt: string | null;
  finalisedBy: string | null;
  sentAt: string | null;
  sentVersionId: string | null;
  floorOverride: { reason: string | null; by: string | null; at: string } | null;
  /** Set while it is with Management for review. */
  /** `byId`: who sent it — they, or Management, can take it back to a draft. */
  review: { requestedAt: string; by: string | null; byId?: string | null } | null;
  /** How the one-time fee is paid, when set. */
  milestoneSplit: MilestoneShare[] | null;
  /** Why Management sent it back, when they did. */
  reviewNote: string | null;
  aiThread: ProposalAiEntry[];
  /** Rates and discounts only for Management, or once the document is final. */
  lineItems: (Omit<ProposalLineDraft, 'unitRate'> & { id: string; unitRate?: number })[];
}

export interface ProposalDocResponse {
  success: boolean;
  document: ProposalDoc;
  canPrice: boolean;
  price?: ProposalPrice;
  pricing?: { clientStateKnown: boolean; clientStateName: string | null };
  /** What stands between this draft and Finalise. Management only. */
  problems?: string[];
}

export interface ProposalDocSummary {
  id: string;
  n: number;
  ref: string;
  status: ProposalDocStatus;
  title: string | null;
  revisionNote: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  finalisedAt: string | null;
  sentAt: string | null;
}

export interface ProposalDealDocs {
  success: boolean;
  canPrice: boolean;
  proposal: {
    id: string;
    kind: 'RETAINER' | 'PROJECT';
    stage: string;
    outcome: 'WON' | 'LOST' | null;
    refNo: string | null;
    company: { id: string; name: string; vertical: string; city: string };
    owner: { id: string; name: string };
  };
  documents: ProposalDocSummary[];
  versions: { id: string; n: number; sentAt: string; scopeSummary: string; fromDocument: { id: string; n: number } | null; value?: number }[];
}

// ── Logins (Credentials plan, Management only) ───────────────────────────────

export type CredentialScope = 'INTERNAL' | 'CLIENT';

/** A login as the list shows it — never the password; the notes only as "has some". */
export interface CredentialRow {
  id: string;
  scope: CredentialScope;
  companyId: string | null;
  company: { id: string; name: string } | null;
  name: string;
  website: string | null;
  username: string | null;
  hasNotes: boolean;
  passwordChangedAt: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  deletedBy?: { id: string; name: string } | null;
}

export interface CredentialLogEntry {
  id: string;
  at: string;
  action: 'SHOW' | 'COPY' | 'CREATE' | 'UPDATE' | 'PASSWORD_CHANGED' | 'DELETE' | 'RESTORE' | 'IMPORT' | 'PURGE';
  credentialId: string | null;
  credentialName: string;
  ip: string | null;
  detail: string | null;
  user: { id: string; name: string };
}

export interface CredentialBody {
  scope: CredentialScope;
  companyId?: string | null;
  name: string;
  website?: string | null;
  username?: string | null;
  password?: string;
  notes?: string | null;
}

export type CredentialImportField = 'name' | 'client' | 'website' | 'username' | 'password' | 'notes';

export interface CredentialImportRow {
  row: number;
  name: string;
  clientText: string;
  client: 'INTERNAL' | string | null;
  clientName: string | null;
  website: string | null;
  username: string | null;
  hasPassword: boolean;
  hasNotes: boolean;
  status: 'OK' | 'NO_PASSWORD' | 'NO_NAME' | 'UNKNOWN_CLIENT' | 'DUPLICATE';
  reason?: string;
}

export interface CredentialImportResult {
  dryRun: boolean;
  headers?: string[];
  mapping?: Partial<Record<CredentialImportField, string | null>>;
  rows: CredentialImportRow[];
  counts: { total: number; ok: number; skipped: number; problems: number; truncated: boolean };
  imported?: number;
}

// ── Subscriptions (Money → Subscriptions, Management only) ───────────────────

export type SubscriptionCycle = 'MONTHLY' | 'YEARLY' | 'UNKNOWN';

export interface SubscriptionPlatformSummary {
  id: string;
  name: string;
  status: 'ACTIVE' | 'CANCELLED' | string;
  notes: string | null;
  plan: string | null;
  cycle: SubscriptionCycle;
  lastInvoice: { id: string; date: string; currency: string; total: number; inr: number | null; estimated: boolean } | null;
  monthlyInr: number | null;
  monthlyEstimated: boolean;
  nextRenewal: string | null;
  spentThisYear: number;
  yearEstimated: boolean;
  yearUnknown: number;
  invoiceCount: number;
}

export interface SubscriptionsView {
  today: string;
  rate: { usdInrRate: number | null; set: boolean };
  totals: {
    spentThisMonth: number;
    monthEstimated: boolean;
    spentThisYear: number;
    yearEstimated: boolean;
    unknownThisYear: number;
    runRate: number;
    runRateEstimated: boolean;
    activePlatforms: number;
  };
  renewingSoon: { id: string; name: string; nextRenewal: string; lastInvoice: SubscriptionPlatformSummary['lastInvoice'] }[];
  platforms: SubscriptionPlatformSummary[];
}

/** What the reader found — every field editable on the review card. */
export interface SubscriptionReadFields {
  vendor?: string | null;
  invoiceNumber?: string | null;
  invoiceDate?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  planName?: string | null;
  currency?: string | null;
  subtotal?: number | null;
  taxAmount?: number | null;
  taxType?: string | null;
  total?: number | null;
  vendorGstin?: string | null;
}

export interface SubscriptionReadResult {
  file: { id: string; mime: string; sizeBytes: number; name: string; url: string };
  aiUsed: boolean;
  reason: string | null;
  fields: SubscriptionReadFields;
  uncertain: string[];
  platformMatch: { id: string; name: string; status: string } | null;
  duplicate: { id: string; uploadedOn: string; message: string } | null;
  recurringCost: { id: string; vendor: string; amount: number; category: string } | null;
  platforms: { id: string; name: string; status: string }[];
  usdInrRate: number | null;
}

export interface SubscriptionInvoiceBody {
  platformId?: string;
  platformName?: string;
  invoiceNumber: string;
  invoiceDate: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  planName?: string | null;
  currency: string;
  subtotal?: number | null;
  taxAmount?: number | null;
  taxType?: string | null;
  total: number;
  inrCharged?: number | null;
  vendorGstin?: string | null;
}

export interface SubscriptionInvoiceRow {
  id: string;
  invoiceNumber: string;
  invoiceDate: string;
  periodStart: string | null;
  periodEnd: string | null;
  planName: string | null;
  currency: string;
  subtotal: number | null;
  taxAmount: number | null;
  taxType: string | null;
  total: number;
  inrCharged: number | null;
  inr: number | null;
  estimated: boolean;
  vendorGstin: string | null;
  fileId: string;
  fileUrl: string;
  costId: string | null;
}

export interface SubscriptionPlatformDetail {
  platform: { id: string; name: string; status: string; notes: string | null };
  invoices: SubscriptionInvoiceRow[];
  priceHistory: { date: string; currency: string; total: number; plan: string | null }[];
}

/** Settings → API. */
export interface ApiScopeInfo {
  key: string;
  group: string;
  label: string;
  description: string;
  /** The day a later box first existed (YYYY-MM-DD); keys made before it never have it ticked. */
  added: string | null;
}

/** Settings → API → Webhooks (API Plan 3). Management only. */
export interface WebhookRow {
  id: string;
  name: string;
  url: string;
  format: 'JSON' | 'SLACK';
  events: string[];
  active: boolean;
  pausedAt: string | null;
  failStreak: number;
  createdBy: { id: string; name: string };
  createdAt: string;
  /** The last 30 days. */
  sent?: number;
  failed?: number;
  last?: { status: 'SENT' | 'FAILED'; at: string } | null;
}

export interface WebhookEventInfo {
  key: string;
  group: 'Sales' | 'Work' | 'Clients' | 'Money';
  label: string;
}

export interface WebhookDeliveryRow {
  id: string;
  event: string;
  status: 'PENDING' | 'SENT' | 'FAILED';
  tries: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
  nextTryAt: string;
}

export interface ApiKeyRow {
  id: string;
  name: string;
  /** The visible start, "fz_live_ab12cd34". The key itself is never sent again. */
  prefix: string;
  scopes: string[];
  /** What its creator can do today — the most "Edit scopes" may tick. */
  allowedScopes: string[];
  createdBy: { id: string; name: string; active: boolean };
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedBy: { id: string; name: string } | null;
  status: 'active' | 'revoked' | 'expired';
}

export interface ApiKeysPage {
  enabled: boolean;
  /** False when the server has no API_KEY_PEPPER: keys cannot be made. */
  configured: boolean;
  maxActive: number;
  activeCount: number;
  expiryChoices: string[];
  scopes: ApiScopeInfo[];
  me: { id: string; name: string };
  myScopes: string[];
  keys: ApiKeyRow[];
  logKeepDays: number;
  endpoints: { method: string; path: string; scopes: string[]; summary: string }[];
  tools: { name: string; title: string; scopes: string[]; writes: boolean }[];
}

export interface ApiKeyCall {
  id: string;
  at: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

/** "Sign in with Flowzen" (API Plan 2): the consent screen, and the connected apps. */
export interface OAuthAuthorizeInfo {
  app: { name: string; host: string; returnsTo: string };
  me: { id: string; name: string; email: string };
  resource: string;
  scopes: ApiScopeInfo[];
  /** Asked for, but not something this person can do. */
  notYours: string[];
}

/** The sign-in request as the app sent it, passed back untouched with the answer. */
export type OAuthAuthorizeParams = {
  client_id: string;
  redirect_uri?: string;
  response_type?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  resource?: string;
};

export interface ConnectedApp {
  id: string;
  app: { name: string; host: string; kind: string };
  person: { id: string; name: string; active: boolean };
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
  revokedBy: { id: string; name: string } | null;
  status: 'active' | 'revoked';
}

export interface ConnectedAppsPage {
  /** True for an admin, who sees everyone's; otherwise only this person's. */
  all: boolean;
  me: string;
  /** Whether this person may connect an app at all ("Connect AI apps" on their access), and if not, why. */
  canConnect: boolean;
  cannotConnectWhy: string | null;
  mcpUrl: string;
  scopes: ApiScopeInfo[];
  grants: ConnectedApp[];
}

/**
 * Where the public API answers, for the examples on Settings → API: the API's
 * own address, made absolute when it is configured as a path.
 */
export const publicApiBase = (): string =>
  /^https?:\/\//.test(API_URL) ? API_URL.replace(/\/+$/, '') : `${typeof window === 'undefined' ? '' : window.location.origin}${API_URL}`;

export interface ServiceCatalogItem {
  id: string;
  name: string;
  category: string | null;
  description: string | null;
  unit: string;
  billing: ProposalBilling;
  active: boolean;
  sortOrder: number;
  /** Management only. */
  standardRate?: number | null;
  /** Management, asked for one client: the rate agreed with them, while it holds. */
  clientRate?: { id: string; rate: number; validTo: string | null } | null;
}

export interface ServiceCatalogInput {
  name: string;
  category?: string | null;
  description?: string | null;
  unit?: string;
  billing?: ProposalBilling;
  standardRate?: number | null;
  active?: boolean;
  sortOrder?: number;
}

// ── Founder page (founder page plan) ─────────────────────────────────────────

/** Unknown, part known (some months or projects have no costs) or known. Never the fee as profit. */
export type FounderProfit = { known: number | null; state: 'none' | 'part' | 'known' };

export type FounderStats = {
  success: boolean;
  /** 13 months, oldest first ("2025-11"); the last is this month, so far. */
  months: string[];
  thisMonth: string;
  health: {
    perMonth: { month: string; invoiced: number; collected: number; retainerBook: number; clientsWon: number; retainersStopped: number }[];
    invoicedLast12: number;
    /** Null when the data does not reach back that far. */
    invoicedYearBefore: number | null;
    collectedLast12: number;
    retainerBookNow: number;
    retainerBookChange3m: number;
  };
  pipeline: {
    byStage: { stage: 'PROSPECT' | 'PROPOSAL_SENT' | 'IN_NEGOTIATION' | 'PROFORMA_ISSUED' | 'VERBAL_YES'; count: number; value: number | null }[];
    winRate: Record<'last6' | 'before6', { won: number; closed: number; percent: number | null }>;
    averageWon: Record<'retainer' | 'project', { count: number; average: number | null }>;
    medianDaysToClose: number | null;
    lostReasons: { reason: string; count: number }[];
  };
  clients: {
    top: { companyId: string; name: string; invoiced: number; collected: number; profit: FounderProfit }[];
    totalInvoiced: number;
    dependence: { top3Percent: number | null; level: 'ok' | 'amber' | 'red' };
    healthMonths: string[];
    healthGrid: {
      retainerId: string;
      companyName: string;
      months: { month: string; health: ClientHealth | null; note: string | null }[];
      red: number;
      amber: number;
    }[];
  };
  team: {
    months: string[];
    departments: {
      departmentId: string | null;
      name: string;
      donePerMonth: { month: string; count: number }[];
      onTimePercent: number | null;
      openTasks: number;
      people: number;
      openPerPerson: number | null;
      overAllocated: number;
    }[];
    notUsing: { from: string; to: string; people: { id: string; name: string; lastActive: string | null }[]; line: string };
  };
  computedAt: string;
  /** This call worked the figures out again. */
  refreshed: boolean;
};

// ── Kit people report (assets self-service plan) ─────────────────────────────

export type AssetRequestKind = 'NEW_KIT' | 'PROBLEM' | 'RETURN' | 'NOT_WITH_ME';
export type AssetRequestStatus = 'OPEN' | 'DONE' | 'REFUSED';

export type AssetRequestRow = {
  id: string;
  kind: AssetRequestKind;
  status: AssetRequestStatus;
  userId: string;
  assetId: string | null;
  name: string | null;
  category: string | null;
  make: string | null;
  model: string | null;
  serialNumber: string | null;
  condition: string | null;
  photoUrl: string | null;
  problem: 'DAMAGED' | 'NOT_WORKING' | null;
  note: string | null;
  reply: string | null;
  handledAt: string | null;
  createdAt: string;
  user: { id: string; name: string };
  handledBy: { id: string; name: string } | null;
  asset: { id: string; tag: string; name: string; status: string; currentHolder: { id: string; name: string } | null } | null;
  /** NEW_KIT, open, for asset.manage: register assets it might already be. */
  matches?: {
    reason: 'serial' | 'similar';
    asset: { id: string; tag: string; name: string; make: string | null; model: string | null; serialNumber: string | null; status: string; currentHolder: { id: string; name: string } | null };
  }[];
};

export type AssetReportBody =
  | {
      kind: 'NEW_KIT';
      name: string;
      category: string;
      make?: string | null;
      model?: string | null;
      serialNumber?: string | null;
      condition?: string | null;
      photoUrl?: string | null;
      note?: string | null;
    }
  | { kind: 'PROBLEM'; assetId: string; problem: 'DAMAGED' | 'NOT_WORKING'; note: string }
  | { kind: 'RETURN'; assetId: string; note?: string | null }
  | { kind: 'NOT_WITH_ME'; assetId: string; note: string };

export type MyKitItem = {
  id: string;
  tag: string;
  name: string;
  category: string;
  make: string | null;
  model: string | null;
  serialNumber: string | null;
  status: string;
  condition: string;
  photoUrl: string | null;
  lastConfirmedAt: string | null;
  since: string | null;
  kind: 'CUSTODY' | 'BOOKING' | null;
  dueAt: string | null;
  /** The stock check is asking about this one. */
  needsCheck: boolean;
  /** What I have already told the asset manager about it, still waiting. */
  openRequests: AssetRequestKind[];
};

export type StockKind = 'RETURNS' | 'USED_UP';
export type StockMoveKind = 'ADD' | 'TAKE' | 'PUT_BACK' | 'USED' | 'LOST' | 'COUNT_FIX';

export type StockItemInput = {
  name: string;
  category: string;
  kind: StockKind;
  location?: string | null;
  photoUrl?: string | null;
  notes?: string | null;
  warnBelow?: number | null;
};

export type StockItemRow = {
  id: string;
  name: string;
  category: string;
  kind: StockKind;
  location: string | null;
  photoUrl: string | null;
  notes: string | null;
  /** In the cupboard now. */
  onHand: number;
  warnBelow: number | null;
  low: boolean;
  archived: boolean;
  /** With people, in total. */
  held: number;
  holders: { id: string; name: string; qty: number }[];
};

export type StockMoveRow = {
  id: string;
  kind: StockMoveKind;
  qty: number;
  note: string | null;
  createdAt: string;
  user: { id: string; name: string } | null;
  by: { id: string; name: string };
};

export type StockItemDetail = StockItemRow & { mine: number; moves: StockMoveRow[] };

export type MyKitSmallItem = { id: string; name: string; kind: StockKind; category: string; location: string | null; qty: number };

export type MyKit = {
  success: boolean;
  held: MyKitItem[];
  smallItems: MyKitSmallItem[];
  check: { open: boolean; startDay?: string; months?: number; pending: number };
  requests: AssetRequestRow[];
  limits: { maxOpen: number; name: number; note: number };
};
