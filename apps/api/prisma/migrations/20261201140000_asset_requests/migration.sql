-- CreateEnum
CREATE TYPE "AssetRequestKind" AS ENUM ('NEW_KIT', 'PROBLEM', 'RETURN', 'NOT_WITH_ME');

-- CreateEnum
CREATE TYPE "AssetRequestStatus" AS ENUM ('OPEN', 'DONE', 'REFUSED');

-- AlterTable
ALTER TABLE "assets" ADD COLUMN     "lastConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "lastConfirmedById" TEXT;

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "assetCheckMonths" INTEGER NOT NULL DEFAULT 3;

-- CreateTable
CREATE TABLE "asset_requests" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "AssetRequestKind" NOT NULL,
    "status" "AssetRequestStatus" NOT NULL DEFAULT 'OPEN',
    "userId" TEXT NOT NULL,
    "assetId" TEXT,
    "name" TEXT,
    "category" "AssetCategory",
    "make" TEXT,
    "model" TEXT,
    "serialNumber" TEXT,
    "condition" "AssetCondition",
    "photoUrl" TEXT,
    "problem" TEXT,
    "note" TEXT,
    "reply" TEXT,
    "handledById" TEXT,
    "handledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "asset_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "asset_requests_organizationId_status_createdAt_idx" ON "asset_requests"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "asset_requests_userId_status_idx" ON "asset_requests"("userId", "status");

-- AddForeignKey
ALTER TABLE "asset_requests" ADD CONSTRAINT "asset_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_requests" ADD CONSTRAINT "asset_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_requests" ADD CONSTRAINT "asset_requests_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_requests" ADD CONSTRAINT "asset_requests_handledById_fkey" FOREIGN KEY ("handledById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

