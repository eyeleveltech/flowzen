import { RolePreset } from '@prisma/client';
import type { PermissionKey } from '@flowzen/shared';
import { hasPermission, type UserSession } from '../middleware/auth.js';
import { MONEY_KEYS } from '../utils/activityAccess.js';
import type { AiTool } from './ai/types.js';

/**
 * Who may ask Zen, and what Zen may read for them.
 *
 * Zen was Management's alone, because every tool read the whole studio:
 * margins by client, the pipeline, every department's work. Heads now ask too,
 * and the rule is the app's own: Zen sees what the asker sees. A tool is
 * offered to somebody only when the screen it reads is one they may open, and
 * the tools a Head does get are narrowed the way those screens are (their
 * departments' work and people, the bell they would see, the history they may
 * read). Without `money.figures`, no rupee figure leaves a tool.
 *
 * Management's Zen is unchanged: every check here answers yes for them.
 */

export type ZenAsker = Pick<UserSession, 'userId' | 'organizationId' | 'preset' | 'permissions' | 'active'>;

/** Management, and team leaders (the HEAD preset). */
export const mayUseZen = (user: Pick<UserSession, 'preset' | 'active'>): boolean =>
  user.active && (user.preset === RolePreset.MANAGEMENT || user.preset === RolePreset.HEAD);

const can = (user: ZenAsker, permission: PermissionKey) => hasPermission(user as UserSession, permission);
const always = () => true;
const needs =
  (...any: PermissionKey[]) =>
  (user: ZenAsker) =>
    any.some((p) => can(user, p));
const management = (user: ZenAsker) => user.preset === RolePreset.MANAGEMENT;

/**
 * Every tool, and what its screen asks of the person opening it. A tool with no
 * entry is offered to nobody: a new one stays out until somebody decides who
 * may use it, which is the safe way to fail.
 */
const TOOL_RULES: Record<string, (user: ZenAsker) => boolean> = {
  // Clients (/companies): company.read.
  searchClients: needs('company.read'),
  getClient: needs('company.read'),
  getOutreach: needs('company.read'),
  // Work: the All Work list and projects (work.all), narrowed to a Head's departments.
  getTasks: needs('work.all'),
  getProjects: needs('work.all'),
  // The Team board (work.team), narrowed to the departments they lead.
  getTeamLoad: needs('work.team'),
  // A department's page: its head, or Management. Checked per department.
  getDepartment: always,
  // Equipment is everybody's to look up.
  getAssets: always,
  // The bell they would see, and the history they may read: narrowed inside.
  getAlerts: always,
  getHistory: always,
  // Sales.
  getPipeline: needs('pipeline.read'),
  getProformas: needs('pipeline.read', 'money.figures'),
  // Money.
  getMonth: needs('money.figures'),
  getInvoices: needs('money.figures'),
  // A retainer month is work as much as money: tasks, deliverables, health.
  // Without money.figures the lookup itself leaves every figure out.
  getMonthCard: needs('money.figures', 'work.all'),
  getCosts: needs('money.figures'),
  getForecast: needs('reports.read'),
  getBrief: needs('reports.read'),
  getSubscriptions: management,
  // Preparing work: every step still goes through their own session.
  draftTask: needs('work.own'),
  prepareTasks: needs('work.own'),
  prepareTaskChanges: needs('work.own'),
  prepareEvent: always,
  prepareFollowUp: needs('company.read'),
  prepareSalesStep: needs('pipeline.write'),
  prepareMonthClose: needs('money.figures'),
  rememberThis: always,
};

export const zenToolAllowed = (user: ZenAsker, name: string): boolean => TOOL_RULES[name]?.(user) ?? false;

/** The tools offered to this person, in the order given. */
export const zenToolsFor = <T extends Pick<AiTool, 'name'>>(user: ZenAsker, tools: readonly T[]): T[] =>
  tools.filter((t) => zenToolAllowed(user, t.name));

/** Every tool name with a rule, for the test that every tool has one. */
export const ZEN_TOOL_RULE_NAMES = Object.keys(TOOL_RULES);

/**
 * Zen's own names for figures, on top of the activity log's: a project's
 * `quoted`, a retainer's `monthlyFee`, a subscription's run-rate.
 */
const ZEN_MONEY_KEYS = new Set([
  ...MONEY_KEYS,
  'quoted',
  'monthlyFee',
  'cost',
  'retainerFee',
  'retainerCost',
  'retainerProfit',
  'monthlyInr',
  'spentThisYear',
  'usdInrRate',
]);

const stripZenMoney = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripZenMoney);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (ZEN_MONEY_KEYS.has(k)) continue;
    out[k] = stripZenMoney(v);
  }
  return out;
};

/**
 * A tool's answer as this person may read it: without `money.figures`, every
 * figure taken out. The tools they get mostly carry none; this is the net
 * under the ones that do (a project's quoted value, a history entry's amount).
 */
export const asSeenBy = (user: ZenAsker, result: unknown): unknown =>
  can(user, 'money.figures') ? result : stripZenMoney(result);

export const seesMoney = (user: ZenAsker): boolean => can(user, 'money.figures');
export const seesClients = (user: ZenAsker): boolean => can(user, 'company.read');
export const isManagement = management;
