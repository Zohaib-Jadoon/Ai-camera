ALTER TABLE "Camera"
 ADD COLUMN "face_enabled" BOOLEAN NOT NULL DEFAULT true,
 ADD COLUMN "face_det_size" INTEGER NOT NULL DEFAULT 640,
 ADD COLUMN "face_min_pixels" INTEGER NOT NULL DEFAULT 64,
 ADD COLUMN "face_match_threshold" DOUBLE PRECISION NOT NULL DEFAULT 0.6,
 ADD COLUMN "attendance_role" TEXT NOT NULL DEFAULT 'OFF',
 ADD COLUMN "reid_enabled" BOOLEAN NOT NULL DEFAULT false,
 ADD COLUMN "reid_group" TEXT NOT NULL DEFAULT '',
 ADD COLUMN "count_enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Person"
 ADD COLUMN "attendance_enabled" BOOLEAN NOT NULL DEFAULT false,
 ADD COLUMN "attendance_timezone" TEXT NOT NULL DEFAULT 'Asia/Karachi',
 ADD COLUMN "shift_start_minute" INTEGER NOT NULL DEFAULT 540,
 ADD COLUMN "shift_end_minute" INTEGER NOT NULL DEFAULT 1020;
CREATE TABLE "AttendanceRecord" (
 "id" TEXT NOT NULL PRIMARY KEY, "person_id" TEXT NOT NULL REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 "day" TEXT NOT NULL, "mode" TEXT NOT NULL, "timezone" TEXT NOT NULL,
 "shift_start_minute" INTEGER NOT NULL, "shift_end_minute" INTEGER NOT NULL,
 "first_seen" TIMESTAMP(3) NOT NULL, "last_seen" TIMESTAMP(3) NOT NULL,
 "entry_at" TIMESTAMP(3), "exit_at" TIMESTAMP(3), "observations" INTEGER NOT NULL DEFAULT 1,
 "camera_ids" TEXT[] NOT NULL, "review_status" TEXT NOT NULL DEFAULT 'PENDING',
 "reviewed_by" TEXT, "reviewed_at" TIMESTAMP(3), "review_note" TEXT, "revision" INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX "AttendanceRecord_person_id_day_mode_key" ON "AttendanceRecord"("person_id", "day", "mode");
CREATE INDEX "AttendanceRecord_day_mode_idx" ON "AttendanceRecord"("day", "mode");
CREATE TABLE "PersonCountSample" (
 "id" TEXT NOT NULL PRIMARY KEY, "camera_id" TEXT NOT NULL REFERENCES "Camera"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 "timestamp" TIMESTAMP(3) NOT NULL, "count" INTEGER NOT NULL CHECK ("count" >= 0)
);
CREATE UNIQUE INDEX "PersonCountSample_camera_id_timestamp_key" ON "PersonCountSample"("camera_id", "timestamp");
CREATE INDEX "PersonCountSample_timestamp_idx" ON "PersonCountSample"("timestamp");
CREATE TABLE "PersonJourney" (
 "id" TEXT NOT NULL PRIMARY KEY, "global_id" TEXT NOT NULL, "camera_id" TEXT NOT NULL,
 "previous_camera_id" TEXT NOT NULL, "track_id" TEXT NOT NULL, "similarity" DOUBLE PRECISION NOT NULL,
 "model" TEXT NOT NULL, "timestamp" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "PersonJourney_global_id_camera_id_track_id_timestamp_key" ON "PersonJourney"("global_id", "camera_id", "track_id", "timestamp");
CREATE INDEX "PersonJourney_timestamp_idx" ON "PersonJourney"("timestamp");
CREATE INDEX "PersonJourney_global_id_timestamp_idx" ON "PersonJourney"("global_id", "timestamp");
CREATE TABLE "AttendanceReceipt" ("id" TEXT NOT NULL PRIMARY KEY, "timestamp" TIMESTAMP(3) NOT NULL);
CREATE INDEX "AttendanceReceipt_timestamp_idx" ON "AttendanceReceipt"("timestamp");
