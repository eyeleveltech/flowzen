import { z } from 'zod';
import { tasksRouter } from '../../routes/tasks.js';
import { outreachRouter } from '../../routes/outreach.js';
import { invoicesRouter, type createInvoiceSchema, type editInvoiceSchema, type paymentEditSchema, type paymentSchema } from '../../routes/invoices.js';
import { proformasRouter, type proformaEditSchema, type retainerBatchSchema } from '../../routes/proformas.js';
import { usageRouter } from '../../routes/usage.js';
import { founderRouter } from '../../routes/founder.js';
import { invoiceFields, subscriptionsRouter, type editSchema as subscriptionEditSchema, type platformEditSchema } from '../../routes/subscriptions.js';
import { assetsRouter, type patchSchema as assetPatchSchema } from '../../routes/assets.js';
import type { assetCreateSchema } from '../assetActions.js';
import type { proformaCreateSchema } from '../proformaIssue.js';
import { storeFile, UploadRefused } from '../files.js';
import { ApiError, notFound, type ApiContext } from './core.js';
import { dispatchOk } from './dispatch.js';
import { getInvoice, getProforma, validId } from './records.js';
import { getAsset } from './assets.js';

/**
 * API Plan 4: the API is Management's, with more powers. Every one of them
 * goes through the app's own route, in this process (dispatch.ts), with the
 * app's own input schema — so a delete lands in Trash exactly as from the
 * app, an invoice is numbered, checked and locked exactly as from Money, and
 * a refusal comes back in the app's own words.
 *
 * Still never: cancelling an invoice, deleting a payment, cancelling or
 * deleting a proforma, deleting a subscription invoice, retiring or deleting
 * an asset, emptying Trash. There is no function for them here.
 */

type In<S extends z.ZodTypeAny> = z.infer<S>;

/**
 * A subscription invoice through the API: the app's own fields, with the
 * file itself (base64) in place of the upload's file id. The API body limit
 * is 1 MB, so the file can be up to about 700 KB.
 */
export const subscriptionInvoiceAddSchema = invoiceFields
  .extend({
    file: z
      .object({
        name: z.string().trim().min(1).max(200).describe('The file name, like "adobe-2026-11.pdf".'),
        contentType: z.enum(['application/pdf', 'image/png', 'image/jpeg']).describe('PDF, PNG or JPG.'),
        base64: z.string().min(1).describe('The file, base64 encoded.'),
      })
      .describe('The invoice file. Required, as in the app.'),
    stopRecurringCostId: z.string().optional().describe('Stop this old recurring cost so the platform is not counted twice.'),
  })
  .refine((v) => v.platformId || v.platformName, { message: 'Say which platform this is: platformId or platformName.', path: ['platformName'] });

const at = (id: string, what: string, rest = '') => {
  if (!validId(id)) throw notFound(what);
  return `/${encodeURIComponent(id)}${rest}`;
};

/** The app's answer without its envelope, for the reads that are shown as the app shows them. */
const body = (out: Record<string, unknown>) => {
  const { success: _s, ...rest } = out ?? {};
  return rest;
};

// ── Deletes: to Trash, as from the app ───────────────────────────────────────

export async function deleteTask(ctx: ApiContext, id: string) {
  await dispatchOk(tasksRouter, ctx.req, { method: 'DELETE', url: at(id, 'Task') });
  return { id, deleted: true, inTrash: true };
}

export async function deleteLead(ctx: ApiContext, id: string) {
  await dispatchOk(outreachRouter, ctx.req, { method: 'DELETE', url: at(id, 'Lead') });
  return { id, deleted: true, inTrash: true };
}

// ── Proformas ────────────────────────────────────────────────────────────────

export async function createProforma(ctx: ApiContext, input: In<typeof proformaCreateSchema>) {
  const out = await dispatchOk(proformasRouter, ctx.req, { method: 'POST', url: '/', body: input });
  return getProforma(ctx, out.proforma.id);
}

/** This month's retainer proformas at once; a month that cannot be raised is skipped and said so. */
export async function raiseRetainerProformas(ctx: ApiContext, input: In<typeof retainerBatchSchema>) {
  return body(await dispatchOk(proformasRouter, ctx.req, { method: 'POST', url: '/retainer-months', body: input }));
}

export async function updateProforma(ctx: ApiContext, id: string, input: In<typeof proformaEditSchema>) {
  await dispatchOk(proformasRouter, ctx.req, { method: 'PATCH', url: at(id, 'Proforma'), body: input });
  return getProforma(ctx, id);
}

// ── Invoices and payments ────────────────────────────────────────────────────

export async function createInvoice(ctx: ApiContext, input: In<typeof createInvoiceSchema>) {
  const out = await dispatchOk(invoicesRouter, ctx.req, { method: 'POST', url: '/', body: input });
  return getInvoice(ctx, (out.data ?? out.invoice).id);
}

export async function updateInvoice(ctx: ApiContext, id: string, input: In<typeof editInvoiceSchema>) {
  await dispatchOk(invoicesRouter, ctx.req, { method: 'PATCH', url: at(id, 'Invoice'), body: input });
  return getInvoice(ctx, id);
}

export async function recordPayment(ctx: ApiContext, invoiceId: string, input: In<typeof paymentSchema>) {
  await dispatchOk(invoicesRouter, ctx.req, { method: 'POST', url: at(invoiceId, 'Invoice', '/payments'), body: input });
  return getInvoice(ctx, invoiceId);
}

export async function updatePayment(ctx: ApiContext, invoiceId: string, paymentId: string, input: In<typeof paymentEditSchema>) {
  if (!validId(paymentId)) throw notFound('Payment');
  await dispatchOk(invoicesRouter, ctx.req, {
    method: 'PATCH',
    url: at(invoiceId, 'Invoice', `/payments/${encodeURIComponent(paymentId)}`),
    body: input,
  });
  return getInvoice(ctx, invoiceId);
}

// ── Management reads ─────────────────────────────────────────────────────────

/** Who used Flowzen: the Usage screen's People view. Not "Screens", which closes the monthly bell. */
export async function usageSummary(ctx: ApiContext, days: 7 | 30) {
  return body(await dispatchOk(usageRouter, ctx.req, { method: 'GET', url: '/summary', query: { days: String(days) } }));
}

/** The Founder page's figures, behind the person's own switch as in the app. */
export async function founderFigures(ctx: ApiContext) {
  return body(await dispatchOk(founderRouter, ctx.req, { method: 'GET', url: '/' }));
}

// ── Subscriptions ────────────────────────────────────────────────────────────

export async function listSubscriptions(ctx: ApiContext) {
  return body(await dispatchOk(subscriptionsRouter, ctx.req, { method: 'GET', url: '/' }));
}

export async function getSubscription(ctx: ApiContext, platformId: string) {
  return body(await dispatchOk(subscriptionsRouter, ctx.req, { method: 'GET', url: at(platformId, 'Platform') }));
}

export async function updatePlatform(ctx: ApiContext, platformId: string, input: In<typeof platformEditSchema>) {
  await dispatchOk(subscriptionsRouter, ctx.req, { method: 'PATCH', url: at(platformId, 'Platform'), body: input });
  return getSubscription(ctx, platformId);
}

/**
 * A subscription invoice with its file. The file is stored exactly as the
 * app's upload stores it (services/files: type and size checked there), then
 * the invoice is saved through the app's own route, which needs the file.
 */
export async function addSubscriptionInvoice(ctx: ApiContext, input: In<typeof subscriptionInvoiceAddSchema>) {
  const { file, ...fields } = input;
  const buffer = Buffer.from(file.base64, 'base64');
  if (buffer.length === 0) throw new ApiError(400, 'invalid_request', 'The file is empty. Send it as base64.');
  let stored;
  try {
    stored = await storeFile({
      organizationId: ctx.user.organizationId,
      userId: ctx.user.userId,
      kind: 'SUBSCRIPTION_INVOICE',
      buffer,
      mime: file.contentType,
      originalName: file.name,
    });
  } catch (e) {
    if (e instanceof UploadRefused) throw new ApiError(e.status, 'file_refused', e.message);
    throw e;
  }
  const out = await dispatchOk(subscriptionsRouter, ctx.req, { method: 'POST', url: '/invoices', body: { ...fields, fileId: stored.id } });
  return body(out);
}

export async function updateSubscriptionInvoice(ctx: ApiContext, invoiceId: string, input: In<typeof subscriptionEditSchema>) {
  return body(await dispatchOk(subscriptionsRouter, ctx.req, { method: 'PATCH', url: `/invoices${at(invoiceId, 'Subscription invoice')}`, body: input }));
}

// ── Assets ───────────────────────────────────────────────────────────────────

export async function createAsset(ctx: ApiContext, input: In<typeof assetCreateSchema>) {
  const out = await dispatchOk(assetsRouter, ctx.req, { method: 'POST', url: '/', body: input });
  return { asset: await getAsset(ctx, out.data.id), warnings: (out.warnings ?? []) as string[] };
}

export async function updateAsset(ctx: ApiContext, id: string, input: In<typeof assetPatchSchema>) {
  await dispatchOk(assetsRouter, ctx.req, { method: 'PATCH', url: at(id, 'Asset'), body: input });
  return getAsset(ctx, id);
}
