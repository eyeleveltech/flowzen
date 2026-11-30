-- Notifications Plan 1: the key a device was made with, and four new push switches. ADD COLUMN only.

-- AlterTable
ALTER TABLE "notification_preferences" ADD COLUMN     "pushDueSoon" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "pushFinished" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "pushImportant" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "pushYourDay" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "push_subscriptions" ADD COLUMN     "keyTag" TEXT;

