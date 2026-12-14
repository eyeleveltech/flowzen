import { z } from 'zod';
import { AssetCategory, AssetCondition, AssetMaintenanceKind, AssetStatus, CostTreatment, CostType, Prisma } from '@prisma/client';
import { ASSET_USEFUL_LIFE } from '@flowzen/shared';
import { prisma } from '../lib/prisma.js';
import { tagWithRetry } from '../utils/assetTag.js';
import { assignCustody, openMovementFor, returnAsset, transfer } from './assetMovement.js';

/**
 * The things done TO an asset, in one place (assets self-service plan).
 *
 * The register's own routes and the request flow (a person's report accepted
 * by the asset manager) both call these, so entering kit, handing it over,
 * taking it back and sending it for repair follow one set of rules — never a
 * copy. Who holds what is still assetMovement's alone: these call it, then
 * write the activity row.
 */

export const holderSelect = { select: { id: true, name: true, active: true } } as const;

export const asDate = (v: string | null | undefined): Date | null => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Every mutation writes one of these, so the audit trail comes free. */
export async function logAsset(
  organizationId: string,
  actorId: string,
  assetId: string,
  verb: string,
  payload: Prisma.InputJsonValue,
): Promise<void> {
  await prisma.activity.create({
    data: { organizationId, actorId, entityType: 'Asset', entityId: assetId, verb, payload },
  });
}

/** A refusal with the status it should be answered with. */
export class AssetActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'AssetActionError';
  }
}

// ─── Entering kit ────────────────────────────────────────────────────────────

export const assetCreateSchema = z.object({
  name: z.string().min(1, 'Give it a name'),
  category: z.nativeEnum(AssetCategory),
  make: z.string().optional().nullable(),
  model: z.string().optional().nullable(),
  serialNumber: z.string().optional().nullable(),
  condition: z.nativeEnum(AssetCondition).default(AssetCondition.GOOD),
  bookable: z.boolean().optional(),
  // Both optional, like the import: kit somebody already has often has no
  // bill to hand. No price is ₹0; no date is today.
  purchasePrice: z.number().nonnegative().default(0),
  purchasedAt: z.string().optional().nullable(),
  vendor: z.string().optional().nullable(),
  invoiceNumber: z.string().optional().nullable(),
  usefulLifeMonths: z.number().int().positive().optional(),
  salvageValue: z.number().nonnegative().default(0),
  warrantyUntil: z.string().optional().nullable(),
  insuredUntil: z.string().optional().nullable(),
  billUrl: z.string().optional().nullable(),
  photoUrl: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  /** Link to the CAPITAL cost that already recorded this spend. */
  costId: z.string().optional().nullable(),
  /** Or raise that cost here, in the same transaction, so it is typed once. */
  createCost: z.boolean().optional(),
});
export type AssetCreateInput = z.infer<typeof assetCreateSchema>;

/**
 * Enter a piece of kit.
 *
 * A duplicate serial number is a WARNING carried back with the created asset,
 * never a refusal. Two identical bodies bought together genuinely do exist, and
 * a register that argues with the person entering the second one is a register
 * that ends up missing it.
 */
export async function createAsset(organizationId: string, actorId: string, d: AssetCreateInput) {
  const purchasedAt = d.purchasedAt ? asDate(d.purchasedAt) : new Date(new Date().toISOString().slice(0, 10));
  if (!purchasedAt) throw new AssetActionError('Give a valid purchase date', 400);

  const warnings: string[] = [];
  if (d.serialNumber?.trim()) {
    const twin = await prisma.asset.findFirst({
      where: { organizationId, serialNumber: d.serialNumber.trim(), deletedAt: null },
      select: { tag: true, name: true },
    });
    if (twin) {
      warnings.push(`Serial ${d.serialNumber.trim()} is already on ${twin.tag} — "${twin.name}". Two identical bodies is fine; a typo is not.`);
    }
  }

  const created = await tagWithRetry(organizationId, d.category, async (tag) =>
    prisma.$transaction(async (tx) => {
      let costId = d.costId ?? null;

      // Raise the CAPITAL cost here so the amount is typed once and the
      // register and the P&L can never disagree about what was paid.
      // Nothing paid, nothing to raise: a ₹0 CAPITAL row is only noise in Money.
      if (!costId && d.createCost && d.purchasePrice > 0) {
        const cost = await tx.cost.create({
          data: {
            organizationId,
            type: CostType.CAPITAL,
            category: 'Equipment',
            vendor: d.vendor?.trim() || 'Unknown',
            amount: d.purchasePrice,
            incurredAt: purchasedAt,
            paidBy: 'Company',
            treatment: CostTreatment.COMPANY_EXPENSE,
            enteredById: actorId,
            notes: `${tag} — ${d.name}`,
          },
        });
        costId = cost.id;
      }

      return tx.asset.create({
        data: {
          organizationId,
          tag,
          name: d.name.trim(),
          category: d.category,
          make: d.make?.trim() || null,
          model: d.model?.trim() || null,
          serialNumber: d.serialNumber?.trim() || null,
          condition: d.condition,
          bookable: d.bookable ?? false,
          costId,
          purchasePrice: d.purchasePrice,
          purchasedAt,
          vendor: d.vendor?.trim() || null,
          invoiceNumber: d.invoiceNumber?.trim() || null,
          usefulLifeMonths: d.usefulLifeMonths ?? ASSET_USEFUL_LIFE[d.category] ?? 60,
          salvageValue: d.salvageValue,
          warrantyUntil: asDate(d.warrantyUntil),
          insuredUntil: asDate(d.insuredUntil),
          billUrl: d.billUrl?.trim() || null,
          photoUrl: d.photoUrl?.trim() || null,
          notes: d.notes?.trim() || null,
        },
        include: { currentHolder: holderSelect },
      });
    }),
  );

  await logAsset(organizationId, actorId, created.id, 'asset.created', {
    tag: created.tag,
    name: created.name,
    category: created.category,
  });
  return { created, warnings };
}

// ─── Handing it over and taking it back ──────────────────────────────────────

type Hand = { organizationId: string; actorId: string; assetId: string; userId: string; conditionOut?: AssetCondition; notes?: string | null };

/** Long-term custody, through assetMovement, logged. */
export async function assignAsset(h: Hand) {
  const result = await assignCustody({
    assetId: h.assetId,
    organizationId: h.organizationId,
    issuedById: h.actorId,
    userId: h.userId,
    conditionOut: h.conditionOut,
    notes: h.notes,
  });
  await logAsset(h.organizationId, h.actorId, result.asset.id, 'asset.assigned', { tag: result.asset.tag, to: h.userId });
  return result;
}

/** Straight from whoever has it to somebody else, in one commit, logged. */
export async function transferAsset(h: Hand) {
  const result = await transfer({
    assetId: h.assetId,
    organizationId: h.organizationId,
    issuedById: h.actorId,
    receivedById: h.actorId,
    userId: h.userId,
    conditionOut: h.conditionOut,
    notes: h.notes,
  });
  await logAsset(h.organizationId, h.actorId, result.asset.id, 'asset.transferred', { tag: result.asset.tag, to: h.userId });
  return result;
}

/** Check it back in, with the condition it came back in, logged. */
export async function returnAssetIn(r: { organizationId: string; actorId: string; assetId: string; conditionIn: AssetCondition; notes?: string | null }) {
  const result = await returnAsset({
    assetId: r.assetId,
    organizationId: r.organizationId,
    receivedById: r.actorId,
    conditionIn: r.conditionIn,
    notes: r.notes,
  });
  await logAsset(r.organizationId, r.actorId, result.asset.id, 'asset.returned', { tag: result.asset.tag, condition: r.conditionIn });
  return result;
}

// ─── Maintenance ─────────────────────────────────────────────────────────────

export const maintenanceSchema = z.object({
  kind: z.nativeEnum(AssetMaintenanceKind).default(AssetMaintenanceKind.REPAIR),
  vendor: z.string().optional().nullable(),
  amount: z.number().nonnegative().optional(),
  sentAt: z.string().optional(),
  notes: z.string().optional().nullable(),
  /** Off by default: small repairs are noise in the P&L. */
  recordCost: z.boolean().optional(),
});
export type MaintenanceInput = z.infer<typeof maintenanceSchema>;

/** Send it for repair. Refused while it is out with somebody: check it in first. */
export async function openMaintenance(organizationId: string, actorId: string, assetId: string, d: MaintenanceInput) {
  const asset = await prisma.asset.findFirst({ where: { id: assetId, organizationId, deletedAt: null } });
  if (!asset) throw new AssetActionError('Asset not found', 404);
  // Off the books: a repair here moved a retired, sold or lost item back to
  // In repair — and closing it then put it in stock.
  if (asset.status === AssetStatus.RETIRED || asset.status === AssetStatus.SOLD || asset.status === AssetStatus.LOST) {
    throw new AssetActionError(`${asset.tag} is ${asset.status.toLowerCase()}. Reinstate it first if it is being repaired.`, 409, 'ASSET_CLOSED');
  }

  const open = await openMovementFor(assetId);
  if (open) {
    throw new AssetActionError(`${asset.tag} is out with somebody. Check it in before sending it for repair.`, 409, 'ASSET_STILL_OUT');
  }

  const sentAt = asDate(d.sentAt) ?? new Date();
  const record = await prisma.$transaction(async (tx) => {
    let costId: string | null = null;
    if (d.recordCost && d.amount) {
      const cost = await tx.cost.create({
        data: {
          organizationId,
          type: CostType.COMPANY,
          category: 'Equipment repair',
          vendor: d.vendor?.trim() || 'Unknown',
          amount: d.amount,
          incurredAt: sentAt,
          paidBy: 'Company',
          treatment: CostTreatment.COMPANY_EXPENSE,
          enteredById: actorId,
          notes: `${asset.tag} — ${asset.name}`,
        },
      });
      costId = cost.id;
    }

    const maintenance = await tx.assetMaintenance.create({
      data: {
        assetId,
        kind: d.kind,
        vendor: d.vendor?.trim() || null,
        amount: d.amount ?? null,
        costId,
        sentAt,
        notes: d.notes?.trim() || null,
        createdById: actorId,
      },
    });

    await tx.asset.update({ where: { id: assetId }, data: { status: AssetStatus.IN_REPAIR } });
    return maintenance;
  });

  await logAsset(organizationId, actorId, assetId, 'asset.maintenance_opened', { tag: asset.tag, kind: d.kind });
  return record;
}
