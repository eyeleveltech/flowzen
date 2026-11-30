-- Retainer health and deliverables: promised vs delivered, client health per month, the contract link.
-- Additive only: CREATE TYPE/TABLE/INDEX, ADD COLUMN and foreign keys.

-- CreateEnum
CREATE TYPE "ClientHealth" AS ENUM ('GREEN', 'AMBER', 'RED');

-- AlterTable
ALTER TABLE "month_cards" ADD COLUMN     "health" "ClientHealth",
ADD COLUMN     "healthNote" TEXT,
ADD COLUMN     "healthSetAt" TIMESTAMP(3),
ADD COLUMN     "healthSetById" TEXT;

-- AlterTable
ALTER TABLE "retainers" ADD COLUMN     "contractUrl" TEXT;

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "deliverableId" TEXT,
ADD COLUMN     "deliverableQty" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "retainer_deliverables" (
    "id" TEXT NOT NULL,
    "retainerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "perMonth" INTEGER NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retainer_deliverables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "month_card_deliverables" (
    "id" TEXT NOT NULL,
    "monthCardId" TEXT NOT NULL,
    "deliverableId" TEXT NOT NULL,
    "promised" INTEGER NOT NULL,

    CONSTRAINT "month_card_deliverables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deliverable_adjustments" (
    "id" TEXT NOT NULL,
    "monthCardId" TEXT NOT NULL,
    "deliverableId" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deliverable_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "retainer_deliverables_retainerId_idx" ON "retainer_deliverables"("retainerId");

-- CreateIndex
CREATE UNIQUE INDEX "month_card_deliverables_monthCardId_deliverableId_key" ON "month_card_deliverables"("monthCardId", "deliverableId");

-- CreateIndex
CREATE INDEX "deliverable_adjustments_monthCardId_idx" ON "deliverable_adjustments"("monthCardId");

-- CreateIndex
CREATE INDEX "tasks_deliverableId_idx" ON "tasks"("deliverableId");

-- AddForeignKey
ALTER TABLE "month_cards" ADD CONSTRAINT "month_cards_healthSetById_fkey" FOREIGN KEY ("healthSetById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retainer_deliverables" ADD CONSTRAINT "retainer_deliverables_retainerId_fkey" FOREIGN KEY ("retainerId") REFERENCES "retainers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "month_card_deliverables" ADD CONSTRAINT "month_card_deliverables_monthCardId_fkey" FOREIGN KEY ("monthCardId") REFERENCES "month_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "month_card_deliverables" ADD CONSTRAINT "month_card_deliverables_deliverableId_fkey" FOREIGN KEY ("deliverableId") REFERENCES "retainer_deliverables"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliverable_adjustments" ADD CONSTRAINT "deliverable_adjustments_monthCardId_fkey" FOREIGN KEY ("monthCardId") REFERENCES "month_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliverable_adjustments" ADD CONSTRAINT "deliverable_adjustments_deliverableId_fkey" FOREIGN KEY ("deliverableId") REFERENCES "retainer_deliverables"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliverable_adjustments" ADD CONSTRAINT "deliverable_adjustments_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_deliverableId_fkey" FOREIGN KEY ("deliverableId") REFERENCES "retainer_deliverables"("id") ON DELETE SET NULL ON UPDATE CASCADE;

