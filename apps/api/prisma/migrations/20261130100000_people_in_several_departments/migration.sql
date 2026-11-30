-- Departments Plan 5: people in more than one department, and tasks that know their department.
-- Additive only, plus one backfill of the new tasks."departmentId" column.

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "departmentId" TEXT;

-- CreateTable
CREATE TABLE "user_departments" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_departments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_departments_departmentId_idx" ON "user_departments"("departmentId");

-- CreateIndex
CREATE UNIQUE INDEX "user_departments_userId_departmentId_key" ON "user_departments"("userId", "departmentId");

-- CreateIndex
CREATE INDEX "tasks_organizationId_departmentId_idx" ON "tasks"("organizationId", "departmentId");

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_departments" ADD CONSTRAINT "user_departments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_departments" ADD CONSTRAINT "user_departments_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: every existing task is for its lead person's current main department
-- (what the department filters showed until now). Tasks whose person has no
-- department stay null.
UPDATE "tasks" t
SET "departmentId" = u."departmentId"
FROM "users" u
WHERE u."id" = t."assigneeId"
  AND u."departmentId" IS NOT NULL;
