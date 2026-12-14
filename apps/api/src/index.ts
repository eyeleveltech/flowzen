/**
 * Flowzen API Core Server
 */

import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import './lib/env.js';
import { logger } from './utils/logger.js';
import { allowedOrigins } from './utils/origins.js';

import { authRouter } from './routes/auth.js';
import { companiesRouter } from './routes/companies.js';
import { outreachRouter } from './routes/outreach.js';
import { proposalsRouter } from './routes/proposals.js';
import { proposalDocumentsRouter } from './routes/proposalDocuments.js';
import { proformasRouter } from './routes/proformas.js';
import { tasksRouter } from './routes/tasks.js';
import { retainersRouter } from './routes/retainers.js';
import { retainerHealthRouter } from './routes/retainerHealth.js';
import { founderRouter } from './routes/founder.js';
import { projectsRouter } from './routes/projects.js';
import { internalProjectsRouter } from './routes/internalProjects.js';
import { teamRouter } from './routes/team.js';
import { sseRouter } from './sse.js';
import { assistantRouter } from './routes/assistant.js';
import { notificationsRouter } from './routes/notifications.js';
import { configRouter } from './routes/config.js';
import { activitiesRouter } from './routes/activities.js';
import { invoicesRouter } from './routes/invoices.js';
import { moneyRouter } from './routes/money.js';
import { followUpsRouter } from './routes/followUps.js';
import { meRouter } from './routes/me.js';
import { forecastRouter } from './routes/forecast.js';
import { briefRouter } from './routes/brief.js';
import { costsRouter } from './routes/costs.js';
import { allocationsRouter } from './routes/allocations.js';
import { usersRouter } from './routes/users.js';
import { departmentsRouter } from './routes/departments.js';
import { profileRouter } from './routes/profile.js';
import { searchRouter } from './routes/search.js';
import { assetsRouter } from './routes/assets.js';
import { assetRequestsRouter } from './routes/assetRequests.js';
import { stockItemsRouter } from './routes/stockItems.js';
import { calendarRouter } from './routes/calendar.js';
import { googleRouter } from './routes/google.js';
import { pushRouter } from './routes/push.js';
import { usageRouter } from './routes/usage.js';
import { feedbackRouter } from './routes/feedback.js';
import { apiKeysRouter } from './routes/apiKeys.js';
import { webhooksRouter } from './routes/webhooks.js';
import { apiV1Router } from './routes/apiV1.js';
import { mcpRouter } from './routes/mcp.js';
import { oauthRouter, wellKnownRouter } from './routes/oauth.js';
import { subscriptionsRouter } from './routes/subscriptions.js';
import { filesRouter } from './routes/files.js';
import { credentialsRouter } from './routes/credentials.js';
import { requestTiming, compressResponses } from './middleware/perf.js';
import { startCredentialPurge } from './services/credentials.js';
import { startAgencyHealthScanner } from './workers/scanner.cron.js';
import { startMonthCardScheduler } from './workers/monthCard.cron.js';
import { startAllocationScheduler } from './workers/allocation.cron.js';
import { startRecurringCostScheduler } from './workers/recurringCost.cron.js';
import { startMondayBriefScheduler } from './workers/brief.cron.js';
import { startAlertDigestScheduler } from './workers/alertDigest.cron.js';
import { startTaskRepeatScheduler } from './workers/taskRepeat.cron.js';
import { startEventReminders } from './workers/eventReminder.cron.js';
import { startGoogleCalendarWorker } from './workers/googleCalendar.cron.js';
import { startUsageCleanup } from './workers/usageCleanup.cron.js';
import { startPushWorker } from './workers/push.cron.js';
import { startApiCleanup } from './workers/apiCleanup.cron.js';
import { startWebhooks } from './workers/webhooks.cron.js';

const app = express();

/**
 * Production sits behind one reverse proxy (Apache, per DEPLOY.md), which sets
 * X-Forwarded-For on every request. Express ignores that header by default, so
 * `req.ip` was the proxy's own address for every request and express-rate-limit
 * refused to key on it at all — throwing ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on
 * real traffic instead of silently mis-limiting. `1` trusts exactly that one
 * hop rather than the whole chain, which is what a single reverse proxy is.
 */
app.set('trust proxy', 1);

app.use(helmet());

// Server-Timing on every answer, a warn line for anything over 500 ms, and
// gzip on JSON — the live stream excepted (middleware/perf.ts, Perf Plan 1).
app.use(requestTiming());
app.use(compressResponses());

/**
 * The public API (API Plan 1): /api/v1 for automation tools, /api/mcp for AI
 * agents. Server to server — no browser is meant to call it — so it gets no
 * CORS at all, and it reads its own JSON so a bad body answers in its own
 * `{ error: { code, message } }` shape. It takes an API key and nothing else.
 */
const PUBLIC_API = /^\/api\/(v1|mcp)(\/|$)/;
const exceptPublicApi =
  (mw: express.RequestHandler): express.RequestHandler =>
  (req, res, next) =>
    PUBLIC_API.test(req.path) ? next() : mw(req, res, next);

app.use(
  exceptPublicApi(
    cors({
      /*
       * Only the web app may call with a session. With no CORS_ORIGIN this
       * used to reflect every origin, credentials included. It now falls
       * back to the app's own address, as the live stream (sse.ts) does.
       */
      origin: allowedOrigins(),
      credentials: true,
    }),
  ),
);
app.use(exceptPublicApi(express.json({ limit: '2mb' })));
app.use(cookieParser());

/**
 * A ceiling on how fast anybody can hammer the API.
 *
 * Rate limiting existed only on `/api/auth`, which stopped somebody guessing
 * passwords and nothing else: a signed-in account could run any other endpoint
 * flat out. This is deliberately loose — 600 requests a minute is far above
 * what the app itself generates, so it never gets in a real person's way — and
 * it is a backstop against a runaway loop or a script, not a security control.
 * The per-account limiter on /api/auth remains the tight one.
 */
app.use(
  '/api',
  rateLimit({
    windowMs: 60_000,
    limit: 600,
    standardHeaders: true,
    legacyHeaders: false,
    // The health check is what a monitor polls; throttling it would make the
    // API look down at exactly the moment somebody is checking whether it is.
    skip: (req) => req.path === '/health',
    message: { success: false, error: 'Too many requests. Slow down and try again in a minute.' },
  }),
);

// Each API key has its own, tighter limit inside (middleware/apiKey.ts).
app.use('/api/v1', apiV1Router);
app.use('/api/mcp', mcpRouter);

/**
 * "Sign in with Flowzen" (API Plan 2): OAuth discovery for the MCP endpoint.
 * At the root, where the standard puts it, and under /api, which is the path
 * the proxy already routes here — the web app forwards the root one to it.
 */
app.use('/.well-known', wellKnownRouter);
app.use('/api/.well-known', wellKnownRouter);
app.use('/api/oauth', oauthRouter);

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), version: 2 });
});

// Mounted domain routers
app.use('/api/auth', authRouter);
app.use('/api/companies', companiesRouter);
app.use('/api/outreach', outreachRouter);
// One base path per router. `/api/pipeline` used to mount this same router a
// second time, publishing all 11 proposal routes on a second address that no
// client ever called — twice the surface for none of the use.
// Proposal documents first: its paths (/catalog, /pricing-setup, /:id/documents,
// /documents/…) are ones the pipeline router does not answer.
app.use('/api/proposals', proposalDocumentsRouter);
app.use('/api/proposals', proposalsRouter);
app.use('/api/proformas', proformasRouter);
app.use('/api/tasks', tasksRouter);
// Deliverables, client health and the contract link (retainer health plan), beside the retainer routes.
// The Founder page: Management with its own switch (founder page plan).
app.use('/api/founder', founderRouter);
app.use('/api/retainers', retainerHealthRouter);
app.use('/api/retainers', retainersRouter);
app.use('/api/projects', projectsRouter);
app.use('/api/team', teamRouter);
app.use('/api/users', usersRouter);
app.use('/api/departments', departmentsRouter);
app.use('/api/profile', profileRouter);
app.use('/api/search', searchRouter);
app.use('/api/stream', sseRouter);
app.use('/api/assistant', assistantRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/config', configRouter);
app.use('/api/activities', activitiesRouter);
app.use('/api/invoices', invoicesRouter);
app.use('/api/money', moneyRouter);
app.use('/api/follow-ups', followUpsRouter);
app.use('/api/me', meRouter);
app.use('/api/forecast', forecastRouter);
app.use('/api/brief', briefRouter);
app.use('/api/costs', costsRouter);
app.use('/api/allocations', allocationsRouter);
app.use('/api/internal-projects', internalProjectsRouter);
// Kit people report (assets self-service plan) — before the register's /:id routes.
// Small items first: the register's GET /:id would read "small" as an asset id.
app.use('/api/assets/small', stockItemsRouter);
app.use('/api/assets', assetRequestsRouter);
app.use('/api/assets', assetsRouter);
app.use('/api/calendar', calendarRouter);
app.use('/api/google', googleRouter);
app.use('/api/push', pushRouter);
app.use('/api/usage', usageRouter);
// "Something confusing? Tell us": anybody sends, Management reads (Ease Plan 3).
app.use('/api/feedback', feedbackRouter);
// Settings → API: making and revoking keys. A signed-in session, like any screen.
app.use('/api/api-keys', apiKeysRouter);
// Webhooks (API Plan 3): Management only, every route.
app.use('/api/webhooks', webhooksRouter);
// Money → Subscriptions, and the invoice files behind it. Management only.
app.use('/api/subscriptions', subscriptionsRouter);
app.use('/api/files', filesRouter);
// Logins: Management only, its own log, never in search or the public API.
app.use('/api/credentials', credentialsRouter);

/*
 * The background workers, staggered (Perf Plan 2, decision 8).
 *
 * Every one of them ran its first tick the moment the server came up — a
 * dozen jobs reading the whole database in the same second, while the first
 * people of the morning were opening My Work after a deploy. Each now starts
 * at its own fixed offset, 20 to 90 seconds in, and keeps its interval from
 * there. Under test nothing waits (each worker already does nothing there).
 */
const afterBoot = (seconds: number, start: () => void) => {
  if (process.env.NODE_ENV === 'test') {
    start();
    return;
  }
  setTimeout(start, seconds * 1000);
};

// Start background health rules scanner
afterBoot(20, startAgencyHealthScanner);

// Keep MonthCards rolling on their own — the 1st of the month should not
// depend on an admin remembering to press "Trigger Month Roll".
afterBoot(30, startMonthCardScheduler);

// Compute proposed PeopleAllocation percentages from completed task counts
// from the 25th onward, so heads have something real to confirm against.
afterBoot(40, startAllocationScheduler);

// Roll recurring costs (rent, internet, software, salaries) forward into a
// new draft row each month, instead of leaving `recurring` a flag nothing reads.
afterBoot(50, startRecurringCostScheduler);

// Mail the Monday brief to everyone with reports.read — the brief itself
// was already real, just never scheduled or sent anywhere.
afterBoot(60, startMondayBriefScheduler);

// §16: "In app first. Email digest for alerts." The in-app half existed; an
// alert only reached somebody who happened to open the app. After the scanner.
afterBoot(70, startAlertDigestScheduler);

// Repeating tasks: the next copy of each, hourly.
afterBoot(80, startTaskRepeatScheduler);
afterBoot(35, startEventReminders);
afterBoot(45, startGoogleCalendarWorker);
afterBoot(85, startUsageCleanup);
afterBoot(25, startPushWorker);
// API call logs (30 days) and Idempotency-Keys (a day), trimmed daily.
afterBoot(90, startApiCleanup);
afterBoot(100, startWebhooks);
// Logins in Recently deleted for 30 days, then gone for good.
afterBoot(55, startCredentialPurge);

app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

app.use(
  (
    err: Error & { status?: number; code?: string },
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    const status = err.status ?? 500;
    if (status >= 500) {
      logger.error(`Unhandled error: ${err.stack ?? err.message}`);
    }
    res.status(status).json({
      success: false,
      error: status >= 500 ? 'Something went wrong' : err.message,
      ...(err.code ? { code: err.code } : {}),
    });
  },
);

const PORT = process.env.PORT || 4000;
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    logger.info(`⚡ Flowzen API server running on port ${PORT}`);
  });
}

export { app };
export default app;
