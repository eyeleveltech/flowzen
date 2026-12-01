-- Open tasks follow their people (2026-12-01, the user's call).
--
-- Since Departments Plan 5 a task keeps the department it was created for.
-- Somebody moved to another department left their open tasks behind on the
-- old one. From now on Edit person and Move people re-home them
-- (services/departmentMembership.ts `rehomeOpenTasks`); this does it once for
-- the people already moved.
--
-- The same rule: an open task whose department nobody on it is in any more
-- (main or "Also works in") goes to the lead's main department. Done and
-- cancelled tasks keep theirs, so past months stay true. Data only: no schema
-- change, nothing dropped.
UPDATE "tasks" t
SET "departmentId" = u."departmentId"
FROM "users" u
WHERE u."id" = t."assigneeId"
  AND u."departmentId" IS NOT NULL
  AND t."deletedAt" IS NULL
  AND t."status" IN ('TODO', 'IN_PROGRESS', 'IN_REVIEW', 'ON_HOLD')
  AND t."departmentId" IS DISTINCT FROM u."departmentId"
  AND NOT EXISTS (
    SELECT 1
    FROM "task_assignees" ta
    JOIN "users" p ON p."id" = ta."userId"
    WHERE ta."taskId" = t."id"
      AND t."departmentId" IS NOT NULL
      AND (
        p."departmentId" = t."departmentId"
        OR EXISTS (SELECT 1 FROM "user_departments" ud WHERE ud."userId" = p."id" AND ud."departmentId" = t."departmentId")
      )
  );
