# Multi-Phase Remediation Plan (`pipe-da890fca`)

Restates goal: fix all audited security vulnerabilities, broken Web–Backend–AI Engine contracts, concurrency/runtime bugs, ESLint/build errors, and Docker/Nginx/CI gaps across `Ai-camera` using `/poteto-mode` and `/ponytail full` discipline. **Execution starts only after explicit human approval.**

---

## 1. Landing Order & Dependency Graph

Factory SQLite pipeline: `pipe-da890fca` (`.factory/tasks/*.json`). Independent PRs branch from trunk cleanly after their listed prerequisites without touching overlapping files:

```text
PR-01 [subtract-dead-code]  (independent, from trunk)
  ├── PR-02 [db-schema-migrations]        -> maps to factory task: design-and-migrate-database-schema-3f30ef
  └── PR-03 [shared-types-infra-guards]   -> maps to factory task: design-system-architecture-and-bound-610d98
        ├── PR-04 [backend-auth-rbac-crud]          (depends: PR-02, PR-03) -> implement-backend-services-and-tests-06da5f
        ├── PR-05 [backend-alerts-analytics-media]  (depends: PR-02, PR-03) -> implement-backend-services-and-tests-06da5f
        └── PR-06 [ai-engine-pipeline-security]     (depends: PR-03)        -> implement-ai-ml-service-and-evaluati-4bb5c4
              └── PR-07 [web-auth-contracts-rbac]   (depends: PR-04, PR-05, PR-06) -> implement-frontend-interface-and-tes-b82b5b
                    └── PR-08 [web-sockets-ui-eslint]      (depends: PR-07)        -> implement-frontend-interface-and-tes-b82b5b
                          └── PR-09 [docker-nginx-ci-ops]  (depends: PR-03, PR-05, PR-06, PR-08) -> prepare-reproducible-build-and-rollb-3a395d
                                └── PR-10 [qa-security-docs-release-gate] (depends: PR-01..PR-09) -> 3d77f9, 685444, 5ff68c, 591d8a
```

**Review-Gated PRs (wait for operator review before merge):**
- `PR-02` (destructive/FK schema migration)
- `PR-04` (auth, OAuth, user RBAC changes)
- `PR-06` (weapon/fire detection thresholds & lookalike filters)
- `PR-07` & `PR-08` (interactive UI / login / live monitor / accessibility changes)
- `PR-09` (production Compose, Nginx, CI gates)

---

## 2. PR Breakdown & Checklists

### PR-01 — Subtract Dead Code, Duplicate Modules & Leaked Env (`subtract-dead-code`)
- [x] **Depends on:** None (trunk)
- [x] **Files touched:**
  - Delete: `apps/backend/prisma/run-seed.js`, `apps/backend/prisma.config.ts.bak`, `apps/backend/src/prisma.service.ts`, `apps/backend/src/prisma.module.ts`, `apps/backend/src/events/{events.controller.ts,events.service.ts,alerts.service.ts}`, `apps/backend/src/streaming/*` (if keeping only `CameraService.testConnection`), `apps/ai-engine/src/{advanced_ai.py,train.py}`, `apps/web/src/store/index.ts`, `apps/web/src/components/{Scene3D.tsx,AlertToast.tsx,ClientOnly.tsx,CustomCursor.tsx,evidence-export-button.tsx}`, `docker/{backend.Dockerfile,web.Dockerfile,ai-engine.Dockerfile}`, `apps/web/Dockerfile`, local untracked `apps/web/.env` + PII-containing root `apps/ai-engine/*.stderr.log`.
  - Edit: `apps/backend/package.json` (remove unused `@nestjs/typeorm`, `typeorm`, `pdfmake`), `apps/web/src/app/page.tsx` (remove `Scene3D` import/render).
- [x] **Change built:** Remove unreferenced/duplicate code, legacy hardcoded password seed script, web-side backend `.env`, phantom Three.js usage, and unused deps prior to refactors.
- [x] **Expected result:** Single DB provider (`src/prisma/`), zero dead/orphaned files, `apps/web` compiles cleanly without missing lockfile packages (`three`/`@react-three/*`).
- [x] **Unit verification:**
  - [x] `cd apps/backend && npm run test && npm run build` passes (`157/157`).
  - [x] `cd apps/web && npm run test && npm run build` passes (`23/23`).
  - [x] `cd apps/ai-engine && .venv\Scripts\python.exe -m unittest discover -s tests` passes (`124/124`).
- [ ] **Live verification:** Run `npm ci --dry-run` / clean lockfile check verifying `apps/web/src/app/page.tsx` renders `/` in `next start` without runtime WebGL/Three errors. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*
- [ ] **Perf check:** Web client landing `/` first-load JS bundle size; probe `next build` route output; baseline measured on trunk at PR start; fail if `/` JS increases over baseline. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-02 — Database Schema & Forward Migration Hardening (`db-schema-migrations`) *(Review-Gated)*
- [x] **Depends on:** `PR-01`
- [x] **Files touched:** `apps/backend/prisma/schema.prisma`, new migration `apps/backend/prisma/migrations/<ts>_integrity_hardening/migration.sql`, `apps/backend/src/readiness.controller.ts`, `apps/backend/src/readiness.controller.spec.ts`.
- [x] **Change built:** Backfill and set `"Person"."room_camera_ids"` `NOT NULL DEFAULT ARRAY[]::TEXT[]`; add `onDelete: SetNull` on `FaceEvent.person`; add foreign keys with safe orphan cleanup (`Notification.user_id`, `AuditLog.user_id`, `Alert.assignee_id`/`reviewed_by`, `PersonRoomMovement.alert_id`); drop redundant `RefreshToken_token_idx`; extend `ReadinessController` probe to verify `AttendanceRecord`, `PersonRoomState`, `PersonRoomMovement`, and `PersonCountSample`.
- [x] **Expected result:** `Person` deletion succeeds cleanly without `P2003`; schema and migrations match with zero nullability drift.
- [x] **Unit verification:**
  - [x] `npx prisma validate && npx prisma generate` succeeds.
  - [x] `readiness.controller.spec.ts` covers new schema readiness queries.
- [ ] **Live verification:** **UNPROVEN LOCALLY (requires Postgres 16).** Run `prisma migrate deploy` + `bash docker/restore-drill.sh` on Docker/Postgres host verifying `DELETE` on `Person` with `FaceEvent` history preserves events with `person_id = NULL`.
- [ ] **Perf check:** `prisma migrate deploy` + `/api/ready` latency; probe HTTP GET `/api/ready`; baseline unmeasured locally (requires DB); fail if `/api/ready` P95 exceeds `100 ms`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-03 — Shared Types, SSRF/Input Boundaries, Proxy & Config Hygiene (`shared-types-infra-guards`)
- [x] **Depends on:** `PR-01`, `PR-02`
- [x] **Files touched:** `packages/types/{package.json,src/index.ts}`, `apps/backend/src/{main.ts,app.module.ts}`, `apps/backend/src/common/utils/camera-credentials.ts`, `apps/backend/src/common/filters/global-exception.filter.ts`, `apps/backend/src/common/utils/camera-credentials.spec.ts`, `apps/backend/src/common/filters/global-exception.filter.spec.ts`, `.env.example`.
- [x] **Change built:** Synchronize `@madad/types` with actual AI/Prisma shapes; turn off global `enableImplicitConversion: true` (replace with explicit query transforms where needed); enable Express `trust proxy`; wire `CacheModule` to Valkey `CACHE_URL` with fallback; enforce strict `CORS_ORIGIN` in production; standardize `JWT_EXPIRES_IN` / `JWT_EXPIRY`; restrict SSRF (block loopback/link-local/private CIDR & internal DNS hosts) in shared URL validator; map Prisma `P2025` -> `404` and log 500 stacks cleanly in `GlobalExceptionFilter`.
- [x] **Expected result:** `"false"` booleans stay `false`; `nginx` forwarded client IPs drive `ThrottlerGuard` & `AuditLog`; SSRF targets are rejected once at boundary; `P2025` returns `404`.
- [x] **Unit verification:**
  - [x] Expand `camera-credentials.spec.ts` to test `127.0.0.1`, `::1`, `169.254.169.254`, `10.0.0.1`, `postgres:5432`, valid `rtsp://`.
  - [x] Expand `global-exception.filter.spec.ts` asserting `P2025` -> `404` and `"false"` boolean rejection.
  - [x] `apps/backend` `tsc --noEmit` & `jest` pass.
- [ ] **Live verification:** Start backend behind local proxy header `X-Forwarded-For: 203.0.113.5` and trigger 6 rapid login attempts; verify throttle triggers only for `203.0.113.5` and `AuditLog.ip_address` records `203.0.113.5`. (Requires Postgres/Valkey.) *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*
- [ ] **Perf check:** Cache read/write overhead with Valkey vs in-memory; probe `/api/analytics/summary`; baseline unmeasured locally; fail if Valkey timeout blocks request > `500 ms`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-04 — Backend Auth, OAuth, Users, Camera & RBAC Hardening (`backend-auth-rbac-crud`) *(Review-Gated)*
- [x] **Depends on:** `PR-02`, `PR-03`
- [x] **Files touched:** `apps/backend/src/auth/{auth.controller.ts,auth.service.ts,google.strategy.ts,jwt.strategy.ts,dto/*}`, `apps/backend/src/users/{users.controller.ts,users.service.ts,dto/*}`, `apps/backend/src/camera/{camera.controller.ts,camera.service.ts,dto/*}`, `apps/backend/src/camera-groups/{camera-groups.controller.ts,camera-groups.service.ts,dto/*}`, `apps/backend/src/zone/{zone.controller.ts,zone.service.ts,dto/*}`, `apps/backend/src/privacy-mask/{privacy-mask.controller.ts,privacy-mask.service.ts}`, `apps/backend/src/settings/settings.service.ts`, `apps/backend/src/email/email.service.ts`, `apps/backend/src/audit/{audit.interceptor.ts,audit.service.ts}`, specs.
- [x] **Change built:** Add explicit DTO classes (`InviteUserDto`, `UpdateUserDto`, `TestConnectionDto`, strengthened `CreateCameraGroupDto`, `CreateZoneDto`, `CreateCameraDto`, `@MaxLength(72)` on passwords); strip `password` hash in `UsersService`; revoke refresh tokens on deactivation/role change; block last-admin/self delete; require `email_verified` in Google OAuth & replace query-string tokens with short-lived one-time code exchange (`POST /auth/oauth/exchange`); fix `forgotPassword` enumeration/atomicity; normalize emails; avoid decrypt-on-list/delete in `CameraService`; add `$transaction` + `movement_role` invariant + engine sync to `CameraGroupsService`; restrict `PrivacyMaskController.remove` to `ADMIN`; fix `ZoneService.update` multi-camera sync; escape HTML in `EmailService`; upsert `UserSettings`; log `PUT` & failed writes in `AuditInterceptor`.
- [x] **Expected result:** Zero mass assignment, zero leaked hashes/secrets, consistent 404/400/403 responses, atomic camera-group updates.
- [x] **Unit verification:** `auth.security.spec.ts`, `registration.security.spec.ts`, `camera.security.spec.ts`, plus new unit specs for `UsersController` mass-assignment rejection, `GoogleStrategy` unverified email rejection, `CameraGroupsService` transaction rollback, and `EmailService` escaping.
- [ ] **Live verification:** Execute Supertest flow against local test app: attempt `PATCH /api/users/:id` with extra `{ role: 'ADMIN' }` as `VIEWER` -> `400`; run Google callback -> verify redirect contains `?code=` only and no `access_token`/`refresh_token`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*
- [ ] **Perf check:** `GET /api/cameras` latency with `N=100` encrypted rows; probe Supertest call before vs after removing `decryptCamera` from list path; trunk baseline unmeasured; fail if list calls exceed `50 ms` or execute > 1 DB query. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-05 — Notifications, Alerts, Analytics, Storage, Recording & Gateway (`backend-alerts-analytics-media`)
- [x] **Depends on:** `PR-02`, `PR-03`
- [x] **Files touched:** `apps/backend/src/notifications/*`, `apps/backend/src/webhooks/*`, `apps/backend/src/escalation/*`, `apps/backend/src/alert-rules/*`, `apps/backend/src/alerts/*`, `apps/backend/src/analytics/*`, `apps/backend/src/storage/*`, `apps/backend/src/recording/*`, `apps/backend/src/faces/*`, `apps/backend/src/people-operations/*`, `apps/backend/src/training/*`, `apps/backend/src/events/{events.gateway.ts,events.module.ts,engine-health.service.ts}`, specs.
- [x] **Change built:**
  - Fix `NotificationsController` (`req.user.sub`), export `NotificationsService`, emit notifications on `AlertsService.create`/`assign`.
  - Fix `AlertsService.create` `P2003` retry (`validAlertData`), person-scoped `KNOWN_FACE_ARRIVAL` cooldown key, strict query validation (`limit >= 1`, enum status); wire `AlertRulesService.evaluateRules`; implement `POST /webhooks/:id/test`, restrict `GET /webhooks` to `ADMIN` + redact secrets, dispatch `alert.created`/`acknowledged`/`camera.online`/`camera.offline`. Restrict `EscalationService` channels to `email|webhook` and run single `@Cron(EVERY_MINUTE)` dispatcher.
  - Fix `AnalyticsService` cache keys (`analytics:hourly:${hours}`), invalidation patterns, bounded lookbacks, SQL aggregation (`$queryRaw`/Prisma `groupBy`), UTC Monday buckets.
  - Fix `FacesService` pagination + reject/avoid returning 4 MB inline blobs on list/events endpoints.
  - Fix `StorageService` (strict raster `jpg|png|webp` magic bytes, relative `/api/storage/snapshot/...` path, HMAC signed query token, serve from S3 or disk); fix `RecordingService` shutdown race, batched purge loop, empty retention env handling, permanent error terminal `FAILED` state in `recoverPending`, cleanup on `PRIVACY_CHANGED`, streaming downloads.
  - Fix `EventsGateway`: accept `WEAPON_INFERENCE_FAILED`/`FIRE_INFERENCE_FAILED` in `EngineHealthService`, add `model_swap_ack`/`sync_registry`/`sync_models` handlers, delegate dataset training start/status over internal Socket RPC instead of `apps/backend` spawning Python, guard `search_video`/`request_forecast`/`join-camera` by role/UUID, and isolate web broadcasts from AI Engine rooms. Fix `PeopleOperationsService.observeFace` lock ordering.
- [x] **Expected result:** End-to-end notification, webhook test, alert rule evaluation, analytics trends, snapshot display, and recording recovery operate cleanly without OOM or races.
- [x] **Unit verification:** Expand `alerts`, `analytics`, `storage`, `recording.recovery`, `faces.security`, `engine-health`, and `events.gateway` specs; `npm run test` & `tsc --noEmit` in `apps/backend` pass.
- [ ] **Live verification:** Replay synthetic `detection`/`fire_event`/`face_event` -> `AlertsService.create` -> assert single `Notification`, `WebhookConfig` HMAC delivery, and `analytics:summary` invalidation; test `GET /api/storage/snapshot/:cam/:file` without signature -> `401`/`403`, with valid HMAC -> `200`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*
- [ ] **Perf check:** `AnalyticsService.getDailyTrend(30)` memory & duration on 100k synthetic rows; probe via Jest/benchmark script; fail if JS heap growth > `25 MB` or query > `150 ms`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-06 — AI Engine Pipeline, Specialist Gates & Concurrency (`ai-engine-pipeline-security`) *(Review-Gated)*
- [x] **Depends on:** `PR-03`
- [x] **Files touched:** `apps/ai-engine/src/{main.py,asgi.py,detector.py,model_registry.py,weapon_specialist.py,weapon_verification.py,fire_specialist.py,fire_verification.py,face_engine.py,face_quality.py,enrollment_image.py,reid_engine.py,clip_engine.py,forecast_engine.py,lpr_engine.py,safety_analyzer.py,traffic_analyzer.py,tracker.py,intrusion.py,motion.py,stationary_classifier.py,data_collector.py,dataset_trainer.py,stream_handler.py,launcher.py}`, `apps/ai-engine/scripts/{check_weapon_negatives.py,diagnose_weapon_video.py,evaluate_fire_tiles.py,evaluate_weapon_checkpoint.py}`, `apps/ai-engine/tests/*`.
- [x] **Change built:**
  - Allow custom SOP model classes in `Detector._yolo_detect`; fix `on_model_swap` to update running `active_camera_detectors[camera_id]` & reload `registry.json` from disk; wire internal Socket handler for training jobs (`DatasetTrainer`).
  - Enforce SHA-256 + `weights_only=True` safe globals (`'ultralytics.nn.tasks.'` trailing dot) across checkpoint loaders; validate `sop_name` against `^[a-z0-9_-]+$`; bound ZIP extraction uncompressed bytes & entry counts; fix `enrollment_image.py` comma check.
  - Add `DEFAULT_OBJECT_FILTERS` thresholds + `WeaponGate` filtering for the 11 everyday lookalike classes so `< 0.55` lookalikes never leak into live overlays, recordings, intrusions, or forecast; keep `FireSpecialist` / `FIRE_NEGATIVES` / review-required alerts active on `fire_smoke` SOP; emit single unified event for falls/fights (`safety_event` only).
  - Add locks to `CLIPSearchEngine` (plus `truncate=True`, ISO timestamp & `similarity`/`score`), `ForecastEngine` (plus per-camera filtering), `DataCollector`, and `ModelRegistry` atomic saves; offload sync `cvtColor`/`resize`/`motion`/`stationary_classifier` from event loop (and skip `MotionDetector` while `continuous_scan=True`); consume `enrichment.result()` asynchronously during camera stalls; fix `FightDetector` snapshot before pair loop + `FightDetector`/`PPEDetector` cleanup; wire/guard `WrongWayDetector` & `SpeedEstimator` cooldown; fix `ReIDEngine` `None`/`NaN` crashes; fix `FaceEngine` `None` policy & edge face bbox clipping & multi-frame confirmation persistence; fix `WeaponGate`/`FireGate` mask resets, stale `zones`, 1px scaling clamp, `StreamHandler` per-capture options/no-webcam-0 fallback, `asgi.py` startup verification, executor `.shutdown()`, `time.monotonic()`, and script Y-axis scaling + `test_fire_verification.py`.
- [x] **Expected result:** Custom SOPs detect cleanly, hot-swaps apply live, lookalike false boxes stop, zero thread races/crashes under multi-camera load, and all unit/eval checks run deterministically.
- [x] **Unit verification:** Run `.venv\Scripts\python.exe -m unittest discover -s tests` (`124` + new concurrency/SOP/CLIP/Forecast/ZipSlip/FightDetector tests) + `compileall`.
- [ ] **Live verification:** Run synthetic 2-camera test harness (`main.py` offline replay script against sample MP4): hot-swap SOP model mid-stream, query CLIP search & per-camera forecast concurrently during inference, trigger mask change + reconnect, assert zero exceptions and single fall/fight emission. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*
- [ ] **Perf check:** Asyncio event-loop max tick lag during 2-camera inference + CLIP indexing; probe loop tick delta via `asyncio.sleep(0.05)` timer in replay harness; trunk baseline unmeasured (currently blocks synchronously); fail if max loop tick lag > `25 ms`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-07 — Web Auth Guarding, Contracts & RBAC Parity (`web-auth-contracts-rbac`) *(Review-Gated)*
- [x] **Depends on:** `PR-04`, `PR-05`, `PR-06`
- [x] **Files touched:** `apps/web/src/proxy.ts` (delete `apps/web/middleware.ts`), `apps/web/src/store/auth-store.ts`, `apps/web/src/lib/{api.ts,session.ts}`, `apps/web/src/components/{SessionSync.tsx,Header.tsx,Sidebar.tsx,NotificationToastManager.tsx,AlertDetailModal.tsx}`, `apps/web/src/hooks/use-api.ts`, `apps/web/src/app/(auth)/{login,register,reset-password}/page.tsx`, `apps/web/src/app/auth/callback/page.tsx`, `apps/web/src/app/(dashboard)/{dashboard,cameras,camera-groups,alert-rules,webhooks,reid,people-operations,escalation,alerts}/page.tsx`, `apps/web/src/app/contact/page.tsx`, tests.
- [x] **Change built:** Fix `src/proxy.ts` route table & `/` marketing access & JWT expiry check; fix `SessionSync`, `localStorage`/cookie deadlock (`api.ts`), logout revocation (`POST /api/auth/logout`), Google OAuth `/api/auth/google` + `?code=` exchange, and login `?next=` open redirect; synchronize UI payloads & types for Alert Rules, Camera Groups (`cameraIds`), Webhook test (`useTestWebhook`), Notification Toast `Ack` persistence, `ReID` CLIP fields (`similarity`/ISO dates), `CamerasPage` group/SOP/CSV parser, `AlertDetailModal` user selector + authenticated PDF export, `DashboardPage`/`Header` truthful metrics, `Header` mobile `canSee` role filtering, `people-operations` `minutes()` parsing, and remove non-functional contact stub (or replace with mailto link).
- [x] **Expected result:** Zero 400/401/403/404 contract mismatches across all dashboard CRUD screens and auth flows.
- [x] **Unit verification:** `cd apps/web && npm run test && npx tsc --noEmit` (expand tests for `proxy` route matcher, `?next=` sanitizer, `minutes()`, alert-rules serializer).
- [ ] **Live verification:** Walk authenticated browser flows against backend+postgres: sign in -> create Alert Rule -> edit/save Camera Group -> trigger Webhook Test -> Ack Toast -> view Notification Bell -> ReID search -> Export PDF -> logout. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*
- [ ] **Perf check:** Initial login + `/dashboard` data waterfall request count; probe browser network tab / Playwright trace; fail if unauthenticated redirect loop occurs or initial API requests exceed `6`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-08 — Web Sockets, AudioContext, Tailwind v4 Styles & ESLint Zero (`web-sockets-ui-eslint`) *(Review-Gated)*
- [x] **Depends on:** `PR-07`
- [x] **Files touched:** `apps/web/next.config.ts`, `apps/web/src/app/{layout.tsx,globals.css}`, `apps/web/src/components/{alert-sound.tsx,BackgroundParticles.tsx,zones/ZoneCanvas.tsx}`, `apps/web/src/app/(dashboard)/{live,safety,traffic,reid,forecast,zones,training,settings}/page.tsx`, remaining ESLint error/warning files in `apps/web/src/`.
- [x] **Change built:** Switch `safety`, `traffic`, `reid`, `forecast` to shared `getSocket()` with reconnect handling; fix `live/page.tsx` `rawCameras` dep churn; rejoin `zones` room on `connect` & enable zone view offline; unify single lazily-closed/resumed `AudioContext` wired to `Header` mute toggle (remove dead `AlertSound` polling); add `remotePatterns` + CSP WebSocket origin support in `next.config.ts`; define Tailwind v4 `@theme` colors + `.glass`/`.glass-panel`/`.font-mono-data` + load `Outfit` font cleanly (drop `'use client'` on root layout); fix all 77 ESLint errors and warnings.
- [x] **Expected result:** `npx eslint .` exits `0` cleanly, dialogs/cards render with proper Tailwind v4 contrast/blur, and WebSocket pages survive >15m token rotation.
- [x] **Unit verification:** `cd apps/web && npx eslint . && npx tsc --noEmit && npm run test && npm run build`.
- [ ] **Live verification:** Open `/live` & `/zones` in headless/CDP browser across simulated JWT expiry/socket reconnect + 10 alert chimes; confirm 1 shared WS connection, zone overlays intact offline, and `AudioContext` count stays `<= 1`. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*
- [ ] **Perf check:** JS heap & AudioContext count over 50 simulated `camera_status` + `alert` events; trunk baseline leaks 1 AudioContext/alert and re-registers 7 listeners/`camera_status`; fail if listener count > 1 set or `AudioContext` > 1. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-09 — Docker, Nginx, Startup Scripts & CI Quality Gates (`docker-nginx-ci-ops`) *(Review-Gated)*
- [x] **Depends on:** `PR-03`, `PR-05`, `PR-06`, `PR-08`
- [x] **Files touched:** `docker/nginx/{nginx.conf,production.conf}`, `Dockerfile`, `apps/backend/Dockerfile`, `apps/ai-engine/{Dockerfile,requirements.txt,package.json}`, `docker-compose.yml`, `compose.production.yml`, `start-platform.bat`, `apps/backend/test/app.e2e-spec.ts`, `.github/workflows/{quality.yml,containers.yml}`, `.factory/config.json`.
- [x] **Change built:** Add `location ^~ /api/` and drop dead `/ai/` in `nginx.conf`; restore `X-Real-IP` & `X-Forwarded-*` in `production.conf`; fix `apps/backend/Dockerfile` (`dist/src/main.js` + monorepo workspaces); share `snapshots` + writable `models` volume between `backend` and `ai-engine` in `compose.production.yml`; restrict DB/Valkey/MinIO ports to internal network in prod & remove weak defaults; wire `WEB_URL` & build-time `NEXT_PUBLIC_*`; align `apps/ai-engine/requirements.txt` (`Pillow`, explicit CUDA/ONNX separation) & weights copy/volume; fix `start-platform.bat` double port-8000 start and cross-platform Python scripts in `apps/ai-engine/package.json`; add ESLint, `tsc --noEmit`, fixed `/api` E2E test, and container builds to CI workflows.
- [x] **Expected result:** Single `docker-compose up --build` serves `/`, `/api/*`, `/api/storage/snapshot/*`, `/socket.io/*` cleanly through Nginx without 404/CORS/WS breaks, and CI catches lint & container failures on every PR.
- [x] **Unit verification:** Backend ESLint (`0` problems), Web ESLint (`0` errors), all unit suites, Python compileall + unittest.
- [ ] **Live verification:** **UNPROVEN LOCALLY (requires Docker daemon).** Run `docker compose up --build -d`, migrate & seed with `SEED_ADMIN_PASSWORD`, verify `/api/ready`, `/api/storage/snapshot/*` via Nginx `:80`, login, WebSocket stream, and `containers.yml` builds.
- [ ] **Perf check:** Backend + Web Docker image build time & image size; probe `docker images`; trunk baseline unmeasured; fail if unbuilt artifacts or `devDependencies` bloat runtime stage beyond target. *(UNPROVEN LOCALLY — requires Docker/Postgres/live browser/GPU)*

---

### PR-10 — Final Verification, Security Audit & Documentation Sync (`qa-security-docs-release-gate`)
- [x] **Depends on:** `PR-01`..`PR-09`
- [x] **Files touched:** `AGENTS.md`, `README.md`, `.env.example`, `docker-compose.yml`, `compose.production.yml`, `start-platform.bat`, `package-lock.json`, `apps/backend/{package.json,Dockerfile,prisma/seed.ts,src/users/users.controller.ts,src/email/email.smtp.spec.ts}`, `apps/web/{package.json,src/components/Sidebar.tsx,src/app/(auth)/login/page.tsx}`, `apps/ai-engine/package.json`.
- [x] **Change built:** Separate `npm run lint` (read-only) from `npm run lint:fix` in `apps/backend/package.json`; remove weak defaults in `.env.example` / `docker-compose.yml` and clean non-secret variable/placeholder names (`AGENTS.md`, `seed.ts`, `users.controller.ts`); prune stale lockfile entries + dev `brace-expansion` high CVE (`npm audit fix`) and upgrade `next`/`eslint-config-next` (`16.4.6`) & `nodemailer` (`^10.6.2`) so prod+dev audit hits `0` critical/`0` high (updating `Sidebar.tsx` and `login/page.tsx` for Next 16.4.6 rules); add real TCP loopback SMTP handshake test (`email.smtp.spec.ts`); add `apps-backend-e2e` to `.factory/config.json`; update `AGENTS.md` and `README.md`; finalize PR-09/10 runtime helpers (`apps/backend/Dockerfile`, `compose.production.yml`, `apps/ai-engine/package.json`, `start-platform.bat`).
- [ ] **Expected result:** `12/13` automated `factory verify .` gates pass and `npm audit` reports `0` critical / `0` high across prod+dev (`0` total in `--omit=dev`), while `secret-content-scan` retains 2 intentional synthetic `db-url-password` fixtures (`.github/workflows/database.yml:20` and `apps/backend/src/application-wiring.spec.ts:16`).
- [x] **Unit verification:** `backend` (`tsc`, `lint`, `40/40` Jest / `235` tests including real TCP `nodemailer` v10 handshake, `build`, `1/1` e2e), `web` (`eslint --max-warnings=0`, `tsc`, `28/28` tests, `next build` on `16.4.6`), `ai-engine` (`compileall`, `144/144` tests + CUDA `GTX 1660 SUPER` `21.39ms` warm inference & `12.6ms` max 2-stream async lag), `npm audit` (`0` critical/`0` high across all deps; `0` total in prod `--omit=dev`), and `factory verify "."` (`12/13` PASS; `secret-content-scan` reports only `.github/workflows/database.yml:20` and `apps/backend/src/application-wiring.spec.ts:16`).
- [ ] **Live verification:** Isolated host PG16 (`11/11` migrations + seed + `pg_dump`/`pg_restore` + `SetNull` FK + 10k-row SQL `< 39ms`) and live Next.js/NestJS + Headless Chrome CDP E2E (login/open-redirect/`/cameras`/`/zones`/`/alerts`) passed locally; full `docker compose` + Nginx + FFmpeg recording + external SMTP relay + live RTSP camera + EasyOCR run remains `UNPROVEN LOCALLY` without Docker/FFmpeg/mail-relay/cameras.
- [ ] **Perf check:** Sustained 10-minute 2-camera replay soak (`ai-engine` RSS memory delta < `10%`, backend RSS delta < `10%`, zero unhandled rejections). *(UNPROVEN LOCALLY — 10-minute live soak + live Docker/RTSP pending; 10k-row PG16 SQL `< 39ms` and 2-stream CUDA synthetic loop lag `12.6ms` verified locally)*

---

### PR-11 — Closure Plan Security, `ws` Override & Faces RBAC (`closure-security`)
- [x] **Depends on:** `PR-10` and Phase A local `madad_vision` backup + `20261130150000_integrity_hardening` migration apply
- [x] **Files touched:** `package.json`, `package-lock.json`, `apps/web/package.json`, `apps/backend/src/application-wiring.spec.ts`, `apps/backend/src/faces/{faces.controller.ts,faces.security.spec.ts}`.
- [x] **Change built:** Remove dummy `:test` password in `application-wiring.spec.ts:16`; add root `"overrides": { "ws": "^8.23.1" }` and sync `package-lock.json` (`ws@8.23.1`, resolving `GHSA-37g9-w4hg-h9qr` across `ws`/`engine.io-client`/`socket.io-client`, `npm audit --omit=dev` = `0`); enforce `@Roles(Role.ADMIN, Role.SECURITY_OPERATOR)` on `GET /faces/persons`, `GET /faces/persons/:id`, `GET /faces/events`, and `GET /faces/unknown` with `VIEWER`/`SECURITY_OPERATOR` contract tests.

---

### PR-12 — Bundled FFmpeg Integration Proof & Compose Config Alignment (`closure-media-ops`)
- [x] **Depends on:** `PR-11`
- [x] **Files touched:** `.env.example`, `AGENTS.md`, `docker-compose.yml`, `compose.production.yml`, `apps/backend/src/recording/{recording.service.ts,recording.ffmpeg.spec.ts}`, `apps/backend/src/streaming/streaming.service.ts`, `docs/factory/PLAN.md`.
- [x] **Change built:** Mount `${MODELS_PATH:-./apps/ai-engine}:/models:ro` and set `YOLO_MODEL=${YOLO_MODEL:-/models/yolov8n.pt}` in `docker-compose.yml` + document `YOLO_MODEL` in `.env.example`; expose `SMTP_HOST`/`SMTP_PORT`/`SMTP_FROM` defaults in `compose.production.yml`; handle empty `FFMPEG_PATH` in `RecordingService` and support `FFPROBE_PATH` in `StreamingService`; add real `@ffmpeg-installer/ffmpeg` + `recordingPrivacy` MP4 encode integration spec (`recording.ffmpeg.spec.ts`); sync `AGENTS.md` to `41` backend test suites.
