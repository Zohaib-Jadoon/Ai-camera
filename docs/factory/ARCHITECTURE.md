# Madad Vision AI — Remediation Architecture (`pipe-da890fca`)

## 1. Core Architectural Changes & Ownership Boundaries
Applied `/poteto-mode` (`architect`, `principle-foundational-thinking`, `principle-boundary-discipline`, `principle-separate-before-serializing-shared-state`) and `/ponytail full`:

1. **Single Authoritative Type & DTO Layer (`packages/types` + Backend DTOs)**
   - Align `@madad/types` with PostgreSQL/Prisma enums and REST/Socket payloads (`CameraStatus: ONLINE|OFFLINE|ERROR`, AI object classes including `person`, `weapon`, `fire`, `LICENSE_PLATE:*`, `Alert.review_status`/`message`, `Recording.object_key`/`status`).
   - Disable global `transformOptions: { enableImplicitConversion: true }` in [main.ts](file:///c:/Users/PC/Documents/GitHub/Ai-camera/apps/backend/src/main.ts) so `"false"` strings are never coerced to `true`; add explicit boolean transforms only on query DTOs that read URL params.
   - Replace every inline TypeScript controller `@Body()` annotation (`UsersController`, `StorageController`, `TrainingController`, `CameraController.testConnection`) with validated `class-validator` DTO classes.

2. **Unified Auth, Session, and Proxy Boundary (`Web` ↔ `Backend`)**
   - Remove duplicate `apps/web/middleware.ts` and `apps/web/src/store/index.ts`; consolidate all Next.js 16 route guarding in `apps/web/src/proxy.ts` covering all dashboard routes, leaving marketing routes (`/`, `/about`, `/contact`) public, validating token structure/expiry, and fixing Google OAuth redirect + one-time code exchange (`/api/auth/google/exchange`).
   - Route all real-time browser pages (`live`, `safety`, `traffic`, `reid`, `forecast`, `zones`) through the single coordinated `getSocket()` client ([socket.ts](file:///c:/Users/PC/Documents/GitHub/Ai-camera/apps/web/src/lib/socket.ts)) with unified JWT refresh and reconnect re-subscription.

3. **Storage & Snapshot URL Architecture**
   - Persist deterministic relative snapshot URLs (`/api/storage/snapshot/<cameraId>/<filename>`) in `Detection` and `Camera` rather than 24h-expiring S3 presigned URLs.
   - Serve snapshots through `StorageController.serveSnapshot` from local disk **or** S3 stream, gated by short-lived HMAC query signatures (verified at `StorageController` boundary using `JWT_SECRET`/`CAMERA_ENCRYPTION_KEY`-independent signing secret or scoped token) so browser `<img>` tags render securely while unauthenticated access is rejected.
   - Remove Nginx extension regex override over `/api/*` in [docker/nginx/nginx.conf](file:///c:/Users/PC/Documents/GitHub/Ai-camera/docker/nginx/nginx.conf) via `location ^~ /api/`.

4. **Split-Container AI Training & Inference Ownership**
   - Move Python training execution (`DatasetTrainer`) out of `apps/backend` Node child processes and into `apps/ai-engine` behind internal Socket.IO RPC (`training_start`, `training_status`, `sync_registry`, `request_model_swap`).
   - In `apps/ai-engine`, keep one shared `ModelRegistry` state loaded atomically (temp-file + `os.replace`) and hot-swap `active_camera_detectors[camera_id]` directly on `request_model_swap`.
   - Separate shared mutable state per actor: isolate `ForecastEngine` / `CLIPSearchEngine` behind explicit locks (`threading.RLock`), isolate `DataCollector` locks per `sop_name`, and pull `enrichment.result()` cleanly without blocking on camera frame delivery.

5. **Database & Schema Integrity (`Prisma 6` + `PostgreSQL 16`)**
   - Remove duplicate `apps/backend/src/prisma.service.ts` + `src/prisma.module.ts` so every module shares `src/prisma/prisma.module.ts` (including `OnModuleDestroy`).
   - Forward migration fixes `Person.room_camera_ids NOT NULL`, adds `onDelete: SetNull` on `FaceEvent.person`, adds foreign keys where omitted (`Alert.camera_id` already present; validate `event_id`/`assignee_id`/`reviewed_by`, `Notification.user_id`, `AuditLog.user_id`, `PersonRoomMovement.alert_id`), and removes redundant `RefreshToken` index.

---

## 2. Canonical Cross-Service Contracts (Post-Fix)

| Flow | Client / Caller | Backend Route / Socket Event | Canonical Shape |
|---|---|---|---|
| **Alert Rules CRUD** | `alert-rules/page.tsx`, `use-api.ts` | `POST/PATCH /api/alert-rules` | `{ name, camera_id?: uuid, zone_id?: uuid, object_type?, alert_type, threshold, severity, cooldown_sec, schedule_mode: 'ALWAYS'\|'SCHEDULED', schedules: [{ day_of_week: 0..6, start_time: 'HH:mm', end_time: 'HH:mm' }], actions: Record<string, boolean> }` |
| **Camera Groups CRUD** | `camera-groups/page.tsx`, `use-api.ts` | `POST/PATCH /api/camera-groups` | `{ name, location?, cameraIds?: uuid[] }` |
| **Webhook Test** | `webhooks/page.tsx`, `useTestWebhook` | `POST /api/webhooks/:id/test` (`ADMIN`) | SSRF-validated outbound test POST with HMAC `X-Webhook-Signature` |
| **Notifications** | `notification-bell.tsx`, `use-notifications.ts` | `GET /api/notifications`, `PATCH /api/notifications/:id/read` | Scoped strictly by `req.user.sub`; populated by `AlertsService.create` |
| **CLIP Visual Search** | `reid/page.tsx` ↔ `EventsGateway` ↔ `clip_engine.py` | WS `search_video` -> `clip_search_result` | `{ results: [{ camera_id, camera_name?, timestamp: ISO8601, similarity: number, snapshot_url? }] }` |
| **Safety / Threats** | `ai-engine/src/main.py` -> `EventsGateway` | Single emit (`threat_alert` for weapons/fire; `safety_event` for fall/fight/PPE) | Exactly one DB `Alert` row + one WS toast event per verified incident |
| **Engine Health** | `ai-engine` -> `EventsGateway` (`engine_health`) | `EngineHealthService.report` | Unified allowlisted error codes (`MODEL_UNAVAILABLE`, `INFERENCE_FAILED`, `WEAPON_INFERENCE_FAILED`, `FIRE_INFERENCE_FAILED`, `REID_*`) mapped to `DEGRADED` |
| **Model Registry & Swap** | `TrainingService` -> `EventsGateway` <-> `ai-engine` | `request_registry`/`sync_registry`, `request_model_swap`/`model_swap_ack`, `training_start`/`training_status` | Shared `models/` volume + live swap updating `active_camera_detectors[camera_id]` |
