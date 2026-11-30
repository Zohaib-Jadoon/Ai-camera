-- Backfill and align "Person"."room_camera_ids" NOT NULL constraint with schema.prisma
UPDATE "Person" SET "room_camera_ids" = ARRAY[]::TEXT[] WHERE "room_camera_ids" IS NULL;
ALTER TABLE "Person"
  ALTER COLUMN "room_camera_ids" SET NOT NULL,
  ALTER COLUMN "room_camera_ids" SET DEFAULT ARRAY[]::TEXT[];

-- Safe orphan cleanup prior to enforcing foreign key constraints
UPDATE "FaceEvent"
  SET "person_id" = NULL
  WHERE "person_id" IS NOT NULL
    AND "person_id" NOT IN (SELECT "id" FROM "Person");

DELETE FROM "Notification"
  WHERE "user_id" NOT IN (SELECT "id" FROM "User");

UPDATE "AuditLog"
  SET "user_id" = NULL
  WHERE "user_id" IS NOT NULL
    AND "user_id" NOT IN (SELECT "id" FROM "User");

UPDATE "Alert"
  SET "assignee_id" = NULL
  WHERE "assignee_id" IS NOT NULL
    AND "assignee_id" NOT IN (SELECT "id" FROM "User");

UPDATE "Alert"
  SET "reviewed_by" = NULL
  WHERE "reviewed_by" IS NOT NULL
    AND "reviewed_by" NOT IN (SELECT "id" FROM "User");

UPDATE "PersonRoomMovement"
  SET "alert_id" = NULL
  WHERE "alert_id" IS NOT NULL
    AND "alert_id" NOT IN (SELECT "id" FROM "Alert");

-- Preserve FaceEvent audit history on Person deletion instead of failing with P2003
ALTER TABLE "FaceEvent" DROP CONSTRAINT IF EXISTS "FaceEvent_person_id_fkey";
ALTER TABLE "FaceEvent"
  ADD CONSTRAINT "FaceEvent_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Notification"
  ADD CONSTRAINT "Notification_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AuditLog"
  ADD CONSTRAINT "AuditLog_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Alert"
  ADD CONSTRAINT "Alert_assignee_id_fkey"
  FOREIGN KEY ("assignee_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Alert"
  ADD CONSTRAINT "Alert_reviewed_by_fkey"
  FOREIGN KEY ("reviewed_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PersonRoomMovement"
  ADD CONSTRAINT "PersonRoomMovement_alert_id_fkey"
  FOREIGN KEY ("alert_id") REFERENCES "Alert"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Drop redundant non-unique index superseded by RefreshToken_token_key (@unique)
DROP INDEX IF EXISTS "RefreshToken_token_idx";
