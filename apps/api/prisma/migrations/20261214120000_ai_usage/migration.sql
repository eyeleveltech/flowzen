-- CreateEnum
CREATE TYPE "AiFeature" AS ENUM ('ZEN', 'PROPOSAL_WRITER', 'BRIEF_SUMMARY');

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "aiPriceInputPerMillion" DECIMAL(10,4),
ADD COLUMN     "aiPriceOutputPerMillion" DECIMAL(10,4),
ADD COLUMN     "zenMonthlyQuestionLimit" INTEGER;

-- CreateTable
CREATE TABLE "ai_usage_months" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT,
    "month" TEXT NOT NULL,
    "feature" "AiFeature" NOT NULL,
    "model" TEXT NOT NULL,
    "questions" INTEGER NOT NULL DEFAULT 0,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ai_usage_months_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_usage_months_organizationId_month_idx" ON "ai_usage_months"("organizationId", "month");

-- CreateIndex
CREATE INDEX "ai_usage_months_organizationId_userId_month_feature_model_idx" ON "ai_usage_months"("organizationId", "userId", "month", "feature", "model");

-- AddForeignKey
ALTER TABLE "ai_usage_months" ADD CONSTRAINT "ai_usage_months_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

