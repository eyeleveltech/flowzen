import { prisma } from '../lib/prisma.js';
import { resolveTaskDepartment } from '../services/departmentMembership.js';
import { emitToOrganization } from '../sse.js';
import { forgetAlertClauses } from '../services/alertClauseCache.js';
import { EXTERNAL_RULES } from '../services/alertRules.js';
import { stockCheckAlerts } from '../services/assetRequests.js';
import { lowStockAlerts } from '../services/stockItems.js';
import { FOLLOW_UP_TASK_TYPE, proposalFollowUpKey } from '../services/followUpTask.js';
import { AlertSeverity, TaskWorkType, TaskStatus } from '@prisma/client';
import { logger } from '../utils/logger.js';
import { jobProfit, percentComplete, costRisk } from '../utils/jobProfit.js';
import { loadWorkCalendar, taskWorkingTime } from '../utils/workCalendar.js';
import { computeTaskTypeMedians, taskTypeGroupKey } from '../utils/taskTypeMedian.js';
import { rupees } from '../utils/money.js';
import { pushNewAlerts } from '../services/push.js';
import { expireLapsedProformas } from '../services/proformaExpiry.js';
import { asStoredDay, moneyClock, orgToday } from '../utils/moneyDates.js';
import { dealStaleness } from '../services/salesFollowUp.js';
import { ACTIVE_DEAL_WHERE, isActiveDeal } from '../services/activeDeal.js';
import { subscriptionAlertsFor } from '../services/subscriptions.js';

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export interface EvaluatedRuleAlert {
  rule: string;
  severity: AlertSeverity;
  entityType: string;
  entityId: string;
  message: string;
}

/**
 * Pure evaluation function running the agency's health rules for an organization.
 * Covers all 12 rules named in the design spec, several split into a HIGH/MED pair
 * the way INVOICE_OVERDUE already was — 18 distinct alert keys in total.
 */
/** "2026-11" → "November 2026". */
const monthWords = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};

/**
 * Client health alerts, evaluated inside the scanner so its resolve pass owns
 * them (retainer health plan, decision 6). `today` is the studio's day.
 */
export async function clientHealthAlerts(organizationId: string, today: string): Promise<EvaluatedRuleAlert[]> {
  const out: EvaluatedRuleAlert[] = [];
  // CLIENT HEALTH (retainer health plan, decision 6). Evaluated here, so this
  // scan's resolve pass owns both: setting a Red month Green — or setting the
  // month at all — closes them on the next scan (the health route runs one
  // straight away).
  //
  //   · CLIENT_HEALTH_RED — a running retainer whose latest judged month is Red.
  //   · CLIENT_HEALTH_NOT_SET — from the 25th, this month not judged yet: a
  //     nudge to the retainer's owner alone (notifications.ts, OWNER_RULES).
  const studioMonth = today.slice(0, 7);
  const judged = await prisma.monthCard.findMany({
    where: { health: { not: null }, retainer: { organizationId, status: 'ACTIVE' } },
    orderBy: { month: 'desc' },
    select: { retainerId: true, month: true, health: true, healthNote: true, retainer: { select: { company: { select: { name: true } } } } },
  });
  const latestJudged = new Map<string, (typeof judged)[number]>();
  for (const c of judged) if (!latestJudged.has(c.retainerId)) latestJudged.set(c.retainerId, c);
  for (const c of latestJudged.values()) {
    if (c.health !== 'RED') continue;
    out.push({
      rule: 'CLIENT_HEALTH_RED',
      severity: AlertSeverity.HIGH,
      entityType: 'Retainer',
      entityId: c.retainerId,
      message: `${c.retainer.company.name}: client health is Red for ${monthWords(c.month)}${c.healthNote ? `. ${c.healthNote}` : '.'}`,
    });
  }
  if (Number(today.slice(8, 10)) >= 25) {
    const unjudged = await prisma.monthCard.findMany({
      where: { month: studioMonth, health: null, retainer: { organizationId, status: 'ACTIVE' } },
      select: { retainerId: true, retainer: { select: { company: { select: { name: true } } } } },
    });
    for (const c of unjudged) {
      out.push({
        rule: 'CLIENT_HEALTH_NOT_SET',
        severity: AlertSeverity.LOW,
        entityType: 'Retainer',
        entityId: c.retainerId,
        message: `How is ${c.retainer.company.name} this month? Set ${monthWords(studioMonth)}'s client health on the retainer.`,
      });
    }
  }

  return out;
}

export async function evaluateAgencyHealthRules(organizationId: string): Promise<EvaluatedRuleAlert[]> {
  const alerts: EvaluatedRuleAlert[] = [];
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 3600 * 1000);
  const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 3600 * 1000);
  const in45Days = new Date(now.getTime() + 45 * 24 * 3600 * 1000);
  // The studio's month and day, not the server's (a UTC server reads the
  // first 5½ hours of the 1st, IST, as the month before).
  const studioToday = orgToday((await moneyClock(organizationId)).timezone, now);
  const currentMonthKey = studioToday.slice(0, 7);
  const dayOfMonth = Number(studioToday.slice(8, 10));

  // 1. RULE: PROPOSAL_STALLED — brief §12: "stage in (Proposal sent, In
  // negotiation) and days since LAST VERSION > 5, outcome null → task to
  // owner, then management at 10 days." Both stages, the 5-day threshold,
  // and the actual follow-up task were all missing before; only a flat
  // 7-day/PROPOSAL_SENT-only/no-task alert existed.
  //
  // Counted from the LAST TOUCH now (Sales next step plan, decision 3), not
  // from the last version: a call or a WhatsApp logged on the deal is contact,
  // and a deal chased every week is not stalled. With no touch recorded it
  // falls back to when the deal entered its stage, as the board does.
  const activeProposals = await prisma.proposal.findMany({
    where: { organizationId, deletedAt: null, stage: { in: ['PROPOSAL_SENT', 'IN_NEGOTIATION'] }, outcome: null },
    include: { company: true, versions: { orderBy: { sentAt: 'desc' } } },
  });
  const stalledToday = orgToday((await moneyClock(organizationId)).timezone, now);
  for (const p of activeProposals) {
    if (p.versions.length === 0) continue;
    // The threshold here is the alert's own (5 days, escalated at 10); the
    // board's "Going stale" uses the org setting. Only the starting point is shared.
    const { daysSinceTouch: daysSince, lastTouchAt } = dealStaleness(p, 0, stalledToday);
    if (daysSince <= 5) continue;
    const escalated = daysSince > 10;
    alerts.push({
      rule: 'PROPOSAL_STALLED',
      severity: escalated ? AlertSeverity.HIGH : AlertSeverity.MED,
      entityType: 'Proposal',
      entityId: p.id,
      message: `Proposal for ${p.company.name} has had no contact for ${daysSince} days${escalated ? '. Escalated to management' : ''}.`,
    });

    // One follow-up task per stall, not one every hourly tick.
    //
    // A stall ends when the deal is touched, so a follow-up finished since the
    // last touch means this stall has already been chased. Only the open ones
    // used to count: marking the task done made the next tick create it again,
    // so "Done" meant "see it again tomorrow" until somebody logged a touch.
    const marker = proposalFollowUpKey(p.id);
    const lastFollowUp = await prisma.task.findFirst({
      // The key is in workId now; older ones carry it in their notes.
      where: { organizationId, deletedAt: null, OR: [{ workId: marker }, { notes: marker }] },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, completedAt: true, updatedAt: true },
    });
    const finished = (s: TaskStatus | undefined) => s === TaskStatus.DONE || s === TaskStatus.CANCELLED;
    const chasedThisStall =
      lastFollowUp != null &&
      (!finished(lastFollowUp.status) || (lastFollowUp.completedAt ?? lastFollowUp.updatedAt) >= lastTouchAt);
    if (!chasedThisStall) {
      await prisma.task.create({
        data: {
          organizationId,
          title: `Follow up: ${p.company.name} proposal`,
          workType: TaskWorkType.INTERNAL,
          workId: marker,
          taskType: FOLLOW_UP_TASK_TYPE,
          // So the chase shows on the client it is about, rather than only in
          // whoever's My Work it landed in.
          companyId: p.company.id,
          assigneeId: p.ownerId,
          createdById: p.ownerId,
          assignees: { create: { userId: p.ownerId } },
          // The owner's main department (Departments Plan 5).
          departmentId: await resolveTaskDepartment(prisma, organizationId, [p.ownerId]),
          // Today in the studio's calendar. `now` in a date column is the UTC
          // day, which is yesterday until 05:30 IST — the deal goes stale at
          // midnight, so the task was born overdue.
          dueDate: asStoredDay(stalledToday),
          assignedAt: now,
          status: TaskStatus.TODO,
          notes: `No contact on this proposal for ${daysSince} days. Get in touch, then mark this done. That counts as the follow-up on the deal.`,
        },
      });
    }
  }

  // 2. RULE: VERBAL_NO_ADVANCE
  const verbalPending = await prisma.proposal.findMany({
    where: {
      organizationId,
      deletedAt: null,
      stage: 'VERBAL_YES',
      outcome: null,
      verbalYesAt: { lt: threeDaysAgo },
    },
    include: { company: true },
  });
  if (verbalPending.length > 0) {
    // sourceId is a polymorphic pointer (§7), not a schema relation, so a
    // proposal's proformas are looked up directly rather than `include`d.
    const proformaCounts = await prisma.proforma.groupBy({
      by: ['sourceId'],
      where: { sourceType: 'PROPOSAL', sourceId: { in: verbalPending.map((p) => p.id) } },
      _count: true,
    });
    const hasProforma = new Set(proformaCounts.map((c) => c.sourceId));
    for (const p of verbalPending) {
      if (!hasProforma.has(p.id)) {
        alerts.push({
          rule: 'VERBAL_NO_ADVANCE',
          severity: AlertSeverity.HIGH,
          entityType: 'Proposal',
          entityId: p.id,
          message: `Verbal agreement with ${p.company.name} waiting over 3 days for advance proforma issuance.`,
        });
      }
    }
  }

  // 3. RULE: PROFORMA_EXPIRED — past its valid-till date and never invoiced.
  // EXPIRED as well as UNPAID: the daily step now marks lapsed ones EXPIRED,
  // and the alert must not vanish the moment it does (Money Plan 2, decision
  // 12). It clears when the proforma is re-raised, cancelled or invoiced.
  const todayStored = asStoredDay(studioToday);
  const expiredProformas = await prisma.proforma.findMany({
    where: {
      organizationId,
      status: { in: ['UNPAID', 'EXPIRED'] },
      validTill: { lt: todayStored },
      invoiceId: null,
    },
    include: { company: true },
  });
  for (const pf of expiredProformas) {
    alerts.push({
      rule: 'PROFORMA_EXPIRED',
      severity: AlertSeverity.MED,
      entityType: 'Proforma',
      entityId: pf.id,
      message: `Proforma ${pf.number} for ${pf.company.name} expired on ${pf.validTill.toISOString().slice(0, 10)}.`,
    });
  }

  // 4. RULE: RETAINER_EXPIRING
  const expiringRetainers = await prisma.retainer.findMany({
    where: {
      organizationId,
      status: 'ACTIVE',
      renewalDate: { lte: in45Days },
    },
    include: { company: true },
  });
  for (const r of expiringRetainers) {
    if (r.renewalDate) {
      // Whole days on the studio's calendar: `renewalDate` is a stored day.
      const days = Math.round((r.renewalDate.getTime() - todayStored.getTime()) / (1000 * 3600 * 24));
      /*
       * The query has no lower bound, so a running retainer whose renewal date
       * has gone by is here too — and read "renewing in -30 days". It is the
       * most pressing case of the three (the term is over and nobody renewed
       * or stopped it), so it stays, said as what it is.
       */
      alerts.push({
        rule: 'RETAINER_EXPIRING',
        severity: days <= 15 ? AlertSeverity.HIGH : AlertSeverity.MED,
        entityType: 'Retainer',
        entityId: r.id,
        message:
          days < 0
            ? `Retainer for ${r.company.name} passed its renewal date ${-days} day${days === -1 ? '' : 's'} ago. Renew it or stop it.`
            : days === 0
              ? `Retainer for ${r.company.name} renews today.`
              : `Retainer for ${r.company.name} renewing in ${days} day${days === 1 ? '' : 's'}.`,
      });
    }
  }

  // 5. RULE: TASK_OVERDUE — not a held task, which TASK_WAITING_HOLD covers.
  const overdueTasks = await prisma.task.findMany({
    where: {
      organizationId,
      deletedAt: null,
      status: { notIn: ['DONE', 'CANCELLED', 'ON_HOLD'] },
      // Before today, in the studio's day. `dueDate` is a date stored as UTC
      // midnight, so `lt: now` called a task overdue from 05:30 IST on the
      // day it was due.
      dueDate: { lt: new Date(`${stalledToday}T00:00:00Z`) },
    },
    include: { assignee: true },
    /*
     * No cap. This took any 30 overdue tasks in no order, and every open alert
     * a run does not produce is resolved (runAgencyHealthScanner) — so with
     * more than 30, alerts for the rest were resolved and raised again from
     * one hour to the next, and which ones showed was chance. Same below.
     */
  });
  for (const t of overdueTasks) {
    alerts.push({
      rule: 'TASK_OVERDUE',
      severity: AlertSeverity.MED,
      entityType: 'Task',
      entityId: t.id,
      message: `Task "${t.title}" assigned to ${t.assignee.name} is overdue.`,
    });
  }

  // 6. RULE: TASK_WAITING_HOLD
  const holdTasks = await prisma.task.findMany({
    where: {
      organizationId,
      deletedAt: null,
      status: 'ON_HOLD',
      waitingOn: 'CLIENT',
      waitingSince: { lt: fiveDaysAgo },
      // Only a task with a client can be waiting on one: an old internal hold
      // marked CLIENT shows as plain On hold (QA19 fixes plan, F06, taskHasClient).
      OR: [{ monthCardId: { not: null } }, { projectId: { not: null } }, { companyId: { not: null } }],
    },
  });
  for (const t of holdTasks) {
    alerts.push({
      rule: 'TASK_WAITING_HOLD',
      severity: AlertSeverity.MED,
      entityType: 'Task',
      entityId: t.id,
      message: `Task "${t.title}" has been waiting on client feedback for over 5 days.`,
    });
  }

  // 7. RULE: INVOICE_OVERDUE & INVOICE_AGING_60 — brief §12: "weighted by
  // that client's median days to pay." A client whose invoices normally
  // take 45 days is not yet a surprise at day 35 past due; a client who
  // always pays on time being overdue at all is the more unusual signal.
  // Severity below reflects deviation from THIS client's own history, not
  // a flat threshold — clients with no paid-invoice history yet keep the
  // conservative flat HIGH, since there's nothing to weight against.
  const paidInvoices = await prisma.invoice.findMany({
    where: { organizationId, status: 'PAID', paidAt: { not: null } },
    select: { companyId: true, raisedAt: true, paidAt: true },
  });
  const daysToPayByCompany = new Map<string, number[]>();
  for (const inv of paidInvoices) {
    const days = Math.round((inv.paidAt!.getTime() - inv.raisedAt.getTime()) / (1000 * 3600 * 24));
    const arr = daysToPayByCompany.get(inv.companyId) ?? [];
    arr.push(days);
    daysToPayByCompany.set(inv.companyId, arr);
  }

  const overdueInvoices = await prisma.invoice.findMany({
    where: {
      organizationId,
      status: { in: ['RAISED', 'OVERDUE'] },
      // Before today, in the studio's day — isOverdueOn, as every screen
      // shows it. `dueAt` is a stored day (UTC midnight), so `lt: now` called
      // an invoice overdue from 05:30 IST on the day it was due.
      dueAt: { lt: todayStored },
    },
    include: { company: true },
  });
  for (const inv of overdueInvoices) {
    const daysOverdue = Math.round((todayStored.getTime() - inv.dueAt.getTime()) / (1000 * 3600 * 24));
    const is60Days = daysOverdue > 60;
    const history = daysToPayByCompany.get(inv.companyId);
    const medianDaysToPay = history ? median(history) : null;
    const severity =
      medianDaysToPay === null
        ? AlertSeverity.HIGH
        : daysOverdue > medianDaysToPay
        ? AlertSeverity.HIGH
        : AlertSeverity.MED;
    alerts.push({
      rule: is60Days ? 'INVOICE_AGING_60' : 'INVOICE_OVERDUE',
      severity,
      entityType: 'Invoice',
      entityId: inv.id,
      message: `Invoice ${inv.number} for ${inv.company.name} is overdue (${is60Days ? '>60 days' : 'due date passed'})${
        medianDaysToPay !== null ? `, ${daysOverdue}d past due against their usual ${Math.round(medianDaysToPay)}d` : ''
      }.`,
    });
  }

  // 8. RULE: MEMBER_OVERALLOCATED
  const teamAllocations = await prisma.peopleAllocation.groupBy({
    by: ['userId'],
    where: { month: currentMonthKey, user: { organizationId } },
    _sum: { percent: true },
    having: { percent: { _sum: { gt: 100 } } },
  });
  for (const alloc of teamAllocations) {
    const user = await prisma.user.findUnique({ where: { id: alloc.userId } });
    if (user) {
      alerts.push({
        rule: 'MEMBER_OVERALLOCATED',
        severity: AlertSeverity.HIGH,
        entityType: 'User',
        entityId: user.id,
        message: `${user.name} is overallocated at ${alloc._sum.percent}% capacity for ${currentMonthKey}.`,
      });
    }
  }

  // 9. RULE: ALLOCATIONS_UNCONFIRMED (past the 25th of month)
  if (dayOfMonth >= 25) {
    const unconfirmedCount = await prisma.peopleAllocation.count({
      where: {
        month: currentMonthKey,
        confirmedAt: null,
        user: { organizationId },
      },
    });
    if (unconfirmedCount > 0) {
      alerts.push({
        rule: 'ALLOCATIONS_UNCONFIRMED',
        severity: AlertSeverity.MED,
        entityType: 'Organization',
        entityId: organizationId,
        message: `${unconfirmedCount} team allocations pending department confirmation for ${currentMonthKey}.`,
      });
    }
  }

  // 10. RULE: PROFORMA_UNPAID — unpaid a week or more, independent of validity.
  // Distinct from PROFORMA_EXPIRED above: a proforma can sit unpaid well inside
  // a long validity window, which EXPIRED alone would never catch.
  const staleProformas = await prisma.proforma.findMany({
    where: {
      organizationId,
      status: 'UNPAID',
      raisedAt: { lt: sevenDaysAgo },
    },
    include: { company: true },
  });
  for (const pf of staleProformas) {
    const days = Math.floor((now.getTime() - pf.raisedAt.getTime()) / (1000 * 3600 * 24));
    alerts.push({
      rule: 'PROFORMA_UNPAID',
      severity: AlertSeverity.MED,
      entityType: 'Proforma',
      entityId: pf.id,
      message: `Proforma ${pf.number} for ${pf.company.name} has sat unpaid for ${days} days.`,
    });
  }

  // 11 & 12. RULE: PROJECT_OVER_ESTIMATE / PROJECT_BEHIND_SCHEDULE
  //
  // ─── What the cost rule used to be ──────────────────────────────────────
  //
  // `actualCost > estimatedCost`, where actualCost was Cost rows ONLY. Two
  // things wrong with that, and the brief names both:
  //
  //   1. It left out the people. §8 defines a project's actual cost as
  //      Cost rows PLUS allocated salary, and on most jobs here the salary is
  //      the larger half. A project overrunning because three designers are on
  //      it never tripped this rule at all.
  //
  //   2. It only fired once the estimate was already gone. §11.3 step 4 asks
  //      for an alert "while there is still time to act", and by the time
  //      spend has passed the estimate at 40% complete, the money is spent.
  //
  // It now PROJECTS: spend so far, divided by how far through the work is,
  // says where the cost lands at this rate. A job 25% done having spent 60% of
  // its estimate is heading for 240% of it, and that is worth knowing in week
  // two rather than at handover. The arithmetic is `utils/jobProfit.ts` — the
  // same functions the project screen and the profit table use, so an alert
  // and the page it links to can never disagree about the number.
  const liveProjects = await prisma.project.findMany({
    where: { organizationId, status: 'LIVE', deletedAt: null },
    include: {
      company: true,
      costs: { where: { deletedAt: null } },
      tasks: { where: { deletedAt: null }, select: { status: true } },
      milestones: { select: { status: true } },
      allocations: { include: { user: { select: { monthlyCost: true } } } },
    },
  });
  for (const p of liveProjects) {
    const profit = jobProfit({
      quotedValue: Number(p.quotedValue),
      directCost: p.costs.reduce((sum, c) => sum + Number(c.amount), 0),
      peopleCost: p.allocations.reduce(
        (sum, a) => sum + (a.percent / 100) * Number(a.user.monthlyCost),
        0,
      ),
    });
    const progress = percentComplete({
      milestones: p.milestones,
      startDate: p.startDate,
      endDate: p.endDate,
      now,
    });
    const risk = costRisk({ profit, percentComplete: progress.percent });

    // WATCH is for the screen, not for an alert. Something that turns into a
    // notification has to be worth interrupting somebody for, and "tracking
    // 12% above estimate" is not.
    //
    // Not sample work: it is given away on purpose, so it has no fee and
    // every rupee spent on it projected as a HIGH "loss" alert.
    if (!p.isSample && (risk.level === 'OVER' || risk.level === 'LOSS')) {
      alerts.push({
        rule: 'PROJECT_OVER_ESTIMATE',
        severity: risk.level === 'LOSS' ? AlertSeverity.HIGH : AlertSeverity.MED,
        entityType: 'Project',
        entityId: p.id,
        // The alert carries the projection too — a notification that only says
        // "38% of the quote spent" makes somebody open the page to find the
        // number that decides whether to act.
        message:
          `${p.name} for ${p.company.name}: ${risk.reason}` +
          (risk.projectedCost != null
            ? ` At this rate it finishes at ${rupees(risk.projectedCost)}.`
            : ''),
      });
    }

    // Delivery pace is a different question from money, and it keeps its own
    // signal — TASKS, not milestones. A milestone moves when a client accepts
    // something, which can lag the work by weeks; task completion is what says
    // whether the team is keeping up.
    if (p.tasks.length > 0) {
      const trackedTasks = p.tasks.filter((t) => t.status !== 'CANCELLED');
      const taskPercent =
        trackedTasks.length > 0
          ? (trackedTasks.filter((t) => t.status === 'DONE').length / trackedTasks.length) * 100
          : 0;
      const totalMs = p.endDate.getTime() - p.startDate.getTime();
      const percentTimeElapsed =
        totalMs > 0 ? Math.min(100, Math.max(0, ((now.getTime() - p.startDate.getTime()) / totalMs) * 100)) : 0;
      if (percentTimeElapsed - taskPercent > 15) {
        alerts.push({
          rule: 'PROJECT_BEHIND_SCHEDULE',
          severity: AlertSeverity.MED,
          entityType: 'Project',
          entityId: p.id,
          message: `${p.name} for ${p.company.name} is ${Math.round(percentTimeElapsed)}% through its timeline but only ${Math.round(taskPercent)}% of tasks are done.`,
        });
      }
    }
  }

  /*
   * 13 & 14 were PERSON_OVERLOADED / PERSON_UNDERLOADED, and they are gone.
   *
   * Both compared a person's open task count against their own trailing 8-week
   * median. The arithmetic worked; what it measured did not. A task is a task
   * whether it is a two-minute rename or a three-day shoot, so the ratio moved
   * on how many rows somebody had rather than on how much work — and a quiet
   * fortnight dragged the median down far enough that a normal week came back
   * as 600%, or 1000%. It named people to management on that basis.
   *
   * Nothing replaces it. Whether somebody has too much on is a question their
   * head answers by looking at the work, which the Team screen still shows —
   * open, overdue and waiting counts, per person, with the tasks behind them.
   */

  // 15. RULE: TASK_AGING — brief §8: "median elapsed for tasks sharing the
  // same templateItemId, or the same title pattern when ad hoc." Templates are
  // gone, so the title pattern is the whole rule — and still not a per-assignee
  // average, which was standing in for a taxonomy that didn't exist yet.
  // Shared with tasks.ts's elapsed-vs-median figure so both mean one "median".
  const medianByGroup = await computeTaskTypeMedians(organizationId);
  if (medianByGroup.size > 0) {
    const openTasks = await prisma.task.findMany({
      where: { organizationId, deletedAt: null, status: { in: ['TODO', 'IN_PROGRESS', 'ON_HOLD'] } },
      // Every open task, not any 200 of them (see TASK_OVERDUE on why a cap churns alerts).
    });
    const calendar = await loadWorkCalendar(organizationId);
    for (const t of openTasks) {
      const taskTypeMedian = medianByGroup.get(taskTypeGroupKey(t));
      if (!taskTypeMedian) continue;
      // Less a hold still running, so a task waiting on the client does not age.
      const elapsed = taskWorkingTime(calendar, { ...t, completedAt: null }, now).totalMinutes;
      if (elapsed > taskTypeMedian * 2) {
        alerts.push({
          rule: 'TASK_AGING',
          severity: AlertSeverity.LOW,
          entityType: 'Task',
          entityId: t.id,
          message: `"${t.title}" has been open more than twice as long as similar tasks usually take.`,
        });
      }
    }
  }

  // 16. RULE: RETAINER_NO_CONTRACT — running with no term at all, distinct
  // from RETAINER_EXPIRING which only fires once a renewal date is close.
  // A month-to-month retainer has no renewalDate, so it never trips that one.
  const noContractRetainers = await prisma.retainer.findMany({
    where: { organizationId, status: 'ACTIVE', termMonths: null },
    include: { company: true },
  });
  for (const r of noContractRetainers) {
    alerts.push({
      rule: 'RETAINER_NO_CONTRACT',
      severity: AlertSeverity.MED,
      entityType: 'Retainer',
      entityId: r.id,
      message: `${r.company.name}'s retainer is running month to month with no signed term.`,
    });
  }

  // 17. RULE: CLIENT_QUIET — no task, meeting or invoice for 21 days. There
  // is still no dedicated Meeting entity, but a logged meeting/call/email/
  // WhatsApp now writes a real Activity row against the Company (see
  // activities.ts's `${type}_logged` verbs), so that's checked here too.
  const twentyOneDaysAgo = new Date(now.getTime() - 21 * 24 * 3600 * 1000);
  const clients = await prisma.company.findMany({
    where: { organizationId, status: 'CLIENT' },
    include: {
      retainers: { select: { id: true, monthCards: { select: { id: true } } } },
      projects: { select: { id: true } },
      invoices: { select: { raisedAt: true }, orderBy: { raisedAt: 'desc' }, take: 1 },
    },
  });
  for (const c of clients) {
    const monthCardIds = c.retainers.flatMap((r) => r.monthCards.map((m) => m.id));
    const projectIds = c.projects.map((p) => p.id);
    if (monthCardIds.length === 0 && projectIds.length === 0) continue; // nothing running yet to go quiet on
    const recentTask = await prisma.task.findFirst({
      where: {
        organizationId,
        deletedAt: null,
        OR: [
          ...(monthCardIds.length > 0 ? [{ monthCardId: { in: monthCardIds } }] : []),
          ...(projectIds.length > 0 ? [{ projectId: { in: projectIds } }] : []),
        ],
        updatedAt: { gte: twentyOneDaysAgo },
      },
      select: { id: true },
    });
    if (recentTask) continue;
    const recentInvoice = c.invoices[0];
    if (recentInvoice && recentInvoice.raisedAt >= twentyOneDaysAgo) continue;
    const recentContact = await prisma.activity.findFirst({
      where: {
        organizationId,
        entityType: 'Company',
        entityId: c.id,
        verb: { in: ['meeting_logged', 'call_logged', 'email_logged', 'whatsapp_logged'] },
        at: { gte: twentyOneDaysAgo },
      },
      select: { id: true },
    });
    if (recentContact) continue;
    alerts.push({
      rule: 'CLIENT_QUIET',
      severity: AlertSeverity.MED,
      entityType: 'Company',
      entityId: c.id,
      message: `${c.name} has had no task activity, contact logged, or invoice in 21 days.`,
    });
  }

  // 18. RULE: MONTH_CARD_NOT_INVOICED — closed 5+ days ago, still no invoice.
  const fiveDaysAgoForCards = fiveDaysAgo;
  const uninvoicedCards = await prisma.monthCard.findMany({
    where: {
      retainer: { organizationId },
      status: 'CLOSED',
      invoiceId: null,
      // A month with no fee — work before a retainer starts — has nothing to invoice.
      revenue: { gt: 0 },
      closedAt: { lt: fiveDaysAgoForCards },
    },
    include: { retainer: { include: { company: true } } },
  });
  for (const mc of uninvoicedCards) {
    alerts.push({
      rule: 'MONTH_CARD_NOT_INVOICED',
      severity: AlertSeverity.MED,
      entityType: 'MonthCard',
      entityId: mc.id,
      message: `${mc.retainer.company.name}'s ${mc.month} month card closed over 5 days ago with no invoice linked.`,
    });
  }

  // 18b. RULE: RETAINER_PROFORMA_NOT_RAISED — billed in advance, the 3rd of
  // the month, and this month has not been asked for yet.
  //
  // An in-advance retainer is paid before the work, so the proforma is the
  // month's first job. Two days' grace for the 1st landing on a weekend; after
  // that the month is being worked for nothing on the record. Months billed
  // after they end are MONTH_CARD_NOT_INVOICED's business, above.
  if (dayOfMonth >= 3) {
    const monthNow = currentMonthKey;
    const cards = await prisma.monthCard.findMany({
      where: {
        month: monthNow,
        invoiceId: null,
        // No fee this month, nothing to ask for.
        revenue: { gt: 0 },
        retainer: { organizationId, status: 'ACTIVE', billing: 'IN_ADVANCE' },
      },
      include: { retainer: { include: { company: true } } },
    });
    if (cards.length > 0) {
      const asked = await prisma.proforma.findMany({
        where: {
          organizationId,
          sourceType: 'MONTH_CARD',
          sourceId: { in: cards.map((c) => c.id) },
          status: { in: ['UNPAID', 'PAID'] },
        },
        select: { sourceId: true },
      });
      const done = new Set(asked.map((a) => a.sourceId));
      for (const mc of cards) {
        if (done.has(mc.id)) continue;
        alerts.push({
          rule: 'RETAINER_PROFORMA_NOT_RAISED',
          severity: AlertSeverity.MED,
          entityType: 'MonthCard',
          entityId: mc.id,
          message: `${mc.retainer.company.name} is billed in advance and ${mc.month}'s proforma has not been raised.`,
        });
      }
    }
  }

  // ── 19-22. The asset rules ────────────────────────────────────────────────
  //
  // These ride the scanner that already runs; no new cron process. Overdue
  // returns and gear stuck with somebody who has left therefore also reach the
  // Monday brief, which reads the same alert feed.

  // 19. RULE: ASSET_OVERDUE — an open booking past its due date.
  // MED at first, HIGH after three days, following the same escalation shape
  // as PROPOSAL_STALLED and INVOICE_OVERDUE rather than inventing a third.
  const overdueBookings = await prisma.assetMovement.findMany({
    where: {
      returnedAt: null,
      kind: 'BOOKING',
      // The due-back day is a day, stored at UTC midnight: overdue from the
      // day after, not from 05:30 on the day it is due back.
      dueAt: { lt: new Date(`${stalledToday}T00:00:00Z`) },
      asset: { organizationId, deletedAt: null },
    },
    include: {
      asset: { select: { id: true, tag: true, name: true } },
      user: { select: { name: true } },
    },
  });
  for (const m of overdueBookings) {
    // Whole days since the due-back day, counted in the studio's calendar.
    const days = Math.round(
      (Date.parse(`${stalledToday}T00:00:00Z`) - Date.parse(`${(m.dueAt as Date).toISOString().slice(0, 10)}T00:00:00Z`)) /
        (1000 * 3600 * 24),
    );
    const escalated = days >= 3;
    alerts.push({
      rule: 'ASSET_OVERDUE',
      severity: escalated ? AlertSeverity.HIGH : AlertSeverity.MED,
      entityType: 'Asset',
      entityId: m.asset.id,
      message: `${m.asset.tag} · ${m.asset.name} was due back ${days} day${days === 1 ? '' : 's'} ago and is still with ${m.user.name}.`,
    });
  }

  // 20. RULE: ASSET_HELD_BY_INACTIVE_USER — kit logged out to somebody whose
  // account is off. HIGH with no escalation: this does not get worse with
  // time, it is already the worst version of itself the moment it is true.
  const strandedAssets = await prisma.asset.findMany({
    where: {
      organizationId,
      deletedAt: null,
      currentHolderId: { not: null },
      currentHolder: { active: false },
    },
    include: { currentHolder: { select: { name: true } } },
  });
  for (const a of strandedAssets) {
    alerts.push({
      rule: 'ASSET_HELD_BY_INACTIVE_USER',
      severity: AlertSeverity.HIGH,
      entityType: 'Asset',
      entityId: a.id,
      message: `${a.tag} · ${a.name} is still logged out to ${a.currentHolder?.name ?? 'somebody'}, whose account is switched off.`,
    });
  }

  // 21. RULE: ASSET_REPAIR_STALE — in for repair for over a fortnight with
  // nothing recorded coming back. Usually means the shop was never chased.
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 3600 * 1000);
  const staleRepairs = await prisma.assetMaintenance.findMany({
    where: {
      returnedAt: null,
      sentAt: { lt: fourteenDaysAgo },
      asset: { organizationId, deletedAt: null, status: 'IN_REPAIR' },
    },
    include: { asset: { select: { id: true, tag: true, name: true } } },
  });
  for (const m of staleRepairs) {
    const days = Math.floor((now.getTime() - m.sentAt.getTime()) / (1000 * 3600 * 24));
    alerts.push({
      rule: 'ASSET_REPAIR_STALE',
      severity: AlertSeverity.MED,
      entityType: 'Asset',
      entityId: m.asset.id,
      message: `${m.asset.tag} · ${m.asset.name} has been at ${m.vendor ?? 'the repair shop'} for ${days} days.`,
    });
  }

  // 22. RULE: ASSET_WARRANTY_EXPIRING — 30 days' notice, LOW. Worth knowing
  // before it lapses because a fault found inside the window is free; the same
  // fault found a week later is not.
  const in30Days = new Date(now.getTime() + 30 * 24 * 3600 * 1000);
  const expiringWarranties = await prisma.asset.findMany({
    where: {
      organizationId,
      deletedAt: null,
      status: { notIn: ['RETIRED', 'SOLD', 'LOST'] },
      warrantyUntil: { gte: now, lte: in30Days },
    },
    select: { id: true, tag: true, name: true, warrantyUntil: true },
  });
  for (const a of expiringWarranties) {
    alerts.push({
      rule: 'ASSET_WARRANTY_EXPIRING',
      severity: AlertSeverity.LOW,
      entityType: 'Asset',
      entityId: a.id,
      message: `${a.tag} · ${a.name} is out of warranty on ${(a.warrantyUntil as Date).toISOString().slice(0, 10)}.`,
    });
  }

  // RULE: INTERNAL_PROJECT_OVERDUE — Internal work plan, decision 5. A running
  // internal project past its target date with work still open: ONE low bell
  // for its owner, linking to the project. It stays open (and is not raised
  // again) until the work is done, the date is moved or the project is closed.
  // Nobody named as owner, nobody to tell. Who sees it is the bell's business:
  // the owner only (OWNER_RULES in routes/notifications.ts).
  const internalToday = orgToday((await moneyClock(organizationId)).timezone, now);
  const pastTarget = await prisma.internalProject.findMany({
    where: { organizationId, status: 'ACTIVE', ownerId: { not: null }, targetDate: { lt: asStoredDay(internalToday) } },
    select: {
      id: true,
      name: true,
      targetDate: true,
      _count: { select: { tasks: { where: { deletedAt: null, status: { notIn: ['DONE', 'CANCELLED'] } } } } },
    },
  });
  for (const ip of pastTarget) {
    const open = ip._count.tasks;
    if (open === 0) continue;
    const target = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(ip.targetDate as Date);
    alerts.push({
      rule: 'INTERNAL_PROJECT_OVERDUE',
      severity: AlertSeverity.LOW,
      entityType: 'InternalProject',
      entityId: ip.id,
      message: `${ip.name} passed its target date (${target}) with ${open} task${open === 1 ? '' : 's'} still open.`,
    });
  }

  // CLIENT HEALTH (retainer health plan, decision 6) — see clientHealthAlerts.
  alerts.push(...(await clientHealthAlerts(organizationId, stalledToday)));

  // RULE: ASSET_STOCK_CHECK (assets self-service plan, decision 6). Every N
  // months from the first working day: one bell per person still holding kit
  // they have not ticked. Evaluated here, so this scan's resolve pass closes a
  // person's bell once everything is ticked or reported "not with me".
  alerts.push(...(await stockCheckAlerts(organizationId, now)));

  // RULE: SMALL_ITEMS_LOW (small items and scan plan, decision 3). One bell
  // per org for the asset managers while any type is below its "warn me
  // below"; this scan's resolve pass closes it once stock is added.
  alerts.push(...(await lowStockAlerts(organizationId)));

  // Subscriptions (Subscriptions plan, decision 8): a renewal in the next
  // week, a price that went up, an invoice that should have arrived by now.
  // Worked out from the invoices alone; a cancelled platform is silent.
  alerts.push(...(await subscriptionAlertsFor(organizationId, now)));

  return alerts;
}


/**
 * §8: "Company.status ... Past when no Active retainer and no Live project
 * and last activity older than 90 days." The Won → Client transition was
 * already real (proposals.ts); nothing ever derived Past, so a company that
 * had gone fully dormant just stayed whatever status it was last given by
 * hand. Deliberately impure (writes), so it's kept out of the pure
 * evaluator above and called alongside it instead.
 */
/** A deal still being worked: the shared active-deal rule (QA19 fixes plan, F01). */
const OPEN_DEAL = ACTIVE_DEAL_WHERE;

/*
 * Two things this rule used to miss, which is how a client with a live deal
 * on the Pipeline board ended up filed under Past:
 *
 *   · an open deal was never looked at — only an active retainer or a live
 *     project kept a company current;
 *   · only activity on the company itself counted, so a proposal being
 *     written, revised and chased for weeks left the company looking
 *     untouched.
 *
 * Both now keep it current, and a company this rule moved to Past that has an
 * open deal again is moved back (restorePastWithOpenDeals).
 */
export async function applyCompanyStatusDerivation(organizationId: string): Promise<void> {
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  const candidates = await prisma.company.findMany({
    where: { organizationId, status: { in: ['PROSPECT', 'CLIENT'] } },
    include: {
      retainers: { where: { status: 'ACTIVE' }, select: { id: true } },
      projects: { where: { status: 'LIVE' }, select: { id: true } },
      proposals: { where: { deletedAt: null }, select: { id: true, outcome: true, stage: true } },
    },
  });

  for (const c of candidates) {
    if (c.retainers.length > 0 || c.projects.length > 0) continue;
    // A deal still being worked keeps a client current, however quiet its own record is.
    if (c.proposals.some(isActiveDeal)) continue;

    const lastActivity = await prisma.activity.findFirst({
      where: {
        organizationId,
        OR: [
          { entityType: 'Company', entityId: c.id },
          // Work on its proposals is contact with the client too.
          ...(c.proposals.length ? [{ entityType: 'Proposal', entityId: { in: c.proposals.map((p) => p.id) } }] : []),
        ],
      },
      orderBy: { at: 'desc' },
      select: { at: true },
    });
    const lastTouched = lastActivity?.at ?? c.createdAt;
    if (lastTouched >= ninetyDaysAgo) continue;

    await prisma.company.update({ where: { id: c.id }, data: { status: 'PAST' } });
    await prisma.activity.create({
      data: {
        organizationId,
        entityType: 'Company',
        entityId: c.id,
        actorId: null,
        verb: 'status_derived_past',
        payload: { reason: 'no active work, no contact in 90 days' },
      },
    });
  }

  await restorePastWithOpenDeals(organizationId);
}

/**
 * Put back what the rule above moved to Past wrongly: a company with an open
 * deal whose last status change was this rule's, not a person's. One a person
 * filed under Past by hand stays there. It goes back to Client if it ever had
 * work with us (a won deal, a retainer or a project), otherwise to Prospect.
 */
async function restorePastWithOpenDeals(organizationId: string): Promise<void> {
  const past = await prisma.company.findMany({
    where: { organizationId, status: 'PAST', proposals: { some: OPEN_DEAL } },
    select: {
      id: true,
      proposals: { select: { outcome: true } },
      retainers: { select: { id: true } },
      projects: { select: { id: true } },
    },
  });

  for (const c of past) {
    const changes = await prisma.activity.findMany({
      where: { organizationId, entityType: 'Company', entityId: c.id, verb: { in: ['status_derived_past', 'company_updated'] } },
      orderBy: { at: 'desc' },
      take: 25,
      select: { verb: true, payload: true },
    });
    const lastStatusChange = changes.find(
      (a) =>
        a.verb === 'status_derived_past' ||
        Boolean((a.payload as { changed?: Record<string, unknown> } | null)?.changed?.status),
    );
    if (lastStatusChange?.verb !== 'status_derived_past') continue;

    const hadWork = c.retainers.length > 0 || c.projects.length > 0 || c.proposals.some((p) => p.outcome === 'WON');
    const status = hadWork ? 'CLIENT' : 'PROSPECT';
    await prisma.company.update({ where: { id: c.id }, data: { status } });
    await prisma.activity.create({
      data: {
        organizationId,
        entityType: 'Company',
        entityId: c.id,
        actorId: null,
        verb: 'status_derived_back',
        payload: { reason: 'an open deal on the pipeline', status },
      },
    });
  }
}

type OpenAlert = { id: string; rule: string; entityType: string; entityId: string; severity: AlertSeverity; message: string };

/**
 * What one scan writes, worked out against the alerts already open
 * (Perf Plan 2, decision 8): one read of the open alerts per organisation,
 * where each evaluated alert used to ask the database on its own.
 *
 * Exactly what the one-at-a-time loop did: an alert still true and changed
 * is updated; one not open yet is created; the same alert evaluated twice in
 * one scan is created once and ends with the last evaluation's words.
 */
export function planAlertWrites(evaluated: EvaluatedRuleAlert[], open: OpenAlert[]) {
  const keyOf = (a: { rule: string; entityType: string; entityId: string }) => `${a.rule}:${a.entityType}:${a.entityId}`;
  // The first open alert per key, as findFirst found one; held as it will
  // stand after this scan's writes.
  const existing = new Map<string, { id: string; severity: AlertSeverity; message: string }>();
  for (const a of open) if (!existing.has(keyOf(a))) existing.set(keyOf(a), { id: a.id, severity: a.severity, message: a.message });
  const updates = new Map<string, { severity: AlertSeverity; message: string }>();
  const creates = new Map<string, EvaluatedRuleAlert>();
  for (const item of evaluated) {
    const key = keyOf(item);
    const held = existing.get(key);
    if (held) {
      /*
       * Still true, and it may have got worse. Only new alerts were
       * written, so one raised at MED never escalated and its words froze:
       * "due back 0 days ago" a week later, "renewing in 45 days" for six
       * weeks. The bell, the digest and the brief sort on this severity.
       */
      if (held.severity !== item.severity || held.message !== item.message) {
        held.severity = item.severity;
        held.message = item.message;
        updates.set(held.id, { severity: item.severity, message: item.message });
      }
    } else {
      // Evaluated twice in one scan: created once, with the last evaluation's words.
      creates.set(key, { ...item });
    }
  }
  return {
    updates: [...updates].map(([id, data]) => ({ id, ...data })),
    creates: [...creates.values()],
  };
}

/**
 * Runs the health scanner across all organizations and updates the Alert table.
 *
 * §13: "re-evaluate all 12 rules. Open new alerts, RESOLVE alerts whose
 * condition no longer holds." The resolve half didn't exist — an alert
 * could sit open in the bell forever after whatever it flagged was fixed.
 */
export async function runAgencyHealthScanner(): Promise<number> {
  const orgs = await prisma.organization.findMany({ select: { id: true } });
  let totalAlertsProcessed = 0;

  for (const org of orgs) {
    try {
      await applyCompanyStatusDerivation(org.id);
      // UNPAID proformas past their valid-till date become EXPIRED, logged.
      await expireLapsedProformas(org.id);

      let createdForOrg = 0;
      const newAlertIds: string[] = [];
      const evaluated = await evaluateAgencyHealthRules(org.id);
      const stillOpenKeys = new Set(evaluated.map((item) => `${item.rule}:${item.entityType}:${item.entityId}`));

      // The alerts already open for the rules just evaluated, in one read.
      const evaluatedRules = [...new Set(evaluated.map((item) => item.rule))];
      const alreadyOpen =
        evaluatedRules.length === 0
          ? []
          : await prisma.alert.findMany({
              where: { organizationId: org.id, resolvedAt: null, rule: { in: evaluatedRules } },
              select: { id: true, rule: true, entityType: true, entityId: true, severity: true, message: true },
            });
      const plan = planAlertWrites(evaluated, alreadyOpen);
      for (const u of plan.updates) {
        await prisma.alert.update({ where: { id: u.id }, data: { severity: u.severity, message: u.message } });
      }
      for (const item of plan.creates) {
        const created = await prisma.alert.create({
          data: {
            organizationId: org.id,
            rule: item.rule,
            severity: item.severity,
            entityType: item.entityType,
            entityId: item.entityId,
            message: item.message,
          },
        });
        newAlertIds.push(created.id);
        totalAlertsProcessed++;
        createdForOrg++;
      }

      // Everything open that this scan evaluates — not the rules other workers
      // own (the calendar's, a proposal sent for review), which it never evaluates
      // and would otherwise close within the hour.
      const openAlerts = await prisma.alert.findMany({
        where: { organizationId: org.id, resolvedAt: null, rule: { notIn: EXTERNAL_RULES } },
        select: { id: true, rule: true, entityType: true, entityId: true },
      });
      const toResolve = openAlerts
        .filter((a) => !stillOpenKeys.has(`${a.rule}:${a.entityType}:${a.entityId}`))
        .map((a) => a.id);
      if (toResolve.length > 0) {
        await prisma.alert.updateMany({ where: { id: { in: toResolve } }, data: { resolvedAt: new Date() } });
      }
      /*
       * Tell the open tabs, without saying what happened.
       *
       * `/notifications` withholds an alert whose rule the reader has no
       * permission for -- a designer is refused the one that names a project's
       * cost estimate. This is a bare signal for that reason: the client
       * re-asks, and the route applies the filter it always has. Putting the
       * alert itself on the wire would hand every connected browser rows the
       * route exists to withhold.
       */
      if (createdForOrg > 0) {
        // The bells' held audiences may not reach the new alerts (services/alertClauseCache.ts).
        forgetAlertClauses(org.id);
        emitToOrganization(org.id, 'notification:new', null);
      }
      await pushNewAlerts(org.id, newAlertIds);
    } catch (err) {
      logger.error(`Agency health scanner error for org ${org.id}: ${err}`);
    }
  }

  return totalAlertsProcessed;
}

/*
 * One scan at a time (Perf Plan 2, decision 8). A scan that runs past the
 * hour — a slow database, a big studio — used to have the next one start on
 * top of it, both reading the same open alerts and both creating the same
 * new ones.
 */
let scanning = false;

/** One tick: a scan, unless the last one is still going. Says which. */
export async function runScannerTick(label = 'Periodic'): Promise<'ran' | 'skipped'> {
  if (scanning) {
    logger.warn(`${label} scanner tick skipped: the last scan is still running.`);
    return 'skipped';
  }
  scanning = true;
  try {
    await runAgencyHealthScanner();
  } catch (e) {
    logger.error(`${label} scanner error: ${e}`);
  } finally {
    scanning = false;
  }
  return 'ran';
}

/**
 * Background runner starting the health scanner on an interval.
 */
export function startAgencyHealthScanner(intervalMs = 3600000) {
  // Run once immediately on start (in non-test environments)
  if (process.env.NODE_ENV !== 'test') {
    void runScannerTick('Initial');
    setInterval(() => void runScannerTick(), intervalMs);
  }
}
