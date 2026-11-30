ALTER TABLE "Alert" ADD COLUMN "message" TEXT;
ALTER TABLE "Camera" ADD COLUMN "movement_role" TEXT NOT NULL DEFAULT 'OFF';
ALTER TABLE "Person" ADD COLUMN "room_camera_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "room_cooldown_sec" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN "room_entry_alerts" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "room_exit_alerts" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "PersonRoomState" (
    "person_id" TEXT NOT NULL,
    "room_id" TEXT NOT NULL,
    "room_name" TEXT NOT NULL,
    "camera_id" TEXT NOT NULL,
    "inside" BOOLEAN NOT NULL,
    "last_seen" TIMESTAMP(3) NOT NULL,
    "changed_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PersonRoomState_pkey" PRIMARY KEY ("person_id")
);
CREATE TABLE "PersonRoomMovement" (
    "id" TEXT NOT NULL,
    "person_id" TEXT NOT NULL,
    "room_id" TEXT NOT NULL,
    "room_name" TEXT NOT NULL,
    "camera_id" TEXT NOT NULL,
    "camera_name" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "message" TEXT NOT NULL,
    "alert_id" TEXT,
    CONSTRAINT "PersonRoomMovement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PersonRoomMovement_person_id_timestamp_idx" ON "PersonRoomMovement"("person_id", "timestamp");
CREATE INDEX "PersonRoomMovement_timestamp_idx" ON "PersonRoomMovement"("timestamp");
ALTER TABLE "PersonRoomState" ADD CONSTRAINT "PersonRoomState_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PersonRoomMovement" ADD CONSTRAINT "PersonRoomMovement_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;
