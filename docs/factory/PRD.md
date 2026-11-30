# Madad Vision AI — Remediation PRD (`pipe-da890fca`)

## 1. Objective
Remediate all audited security vulnerabilities, broken Web–Backend–AI Engine contracts, runtime bugs, concurrency races, ESLint/type failures, and Docker/Nginx/CI gaps across `apps/web`, `apps/backend`, `apps/ai-engine`, `packages/types`, and root infrastructure with the smallest complete diff (`/ponytail full`) and explicit phase boundaries (`/poteto-mode`).

---

## 2. Scope & Ponytail Non-Goals (Explicit Cuts)
To minimize complexity and attack surface, dead or speculative artifacts are removed before hardening active paths:
- **Delete instead of maintaining:**
  - Legacy seed script [prisma/run-seed.js](file:///c:/Users/PC/Documents/GitHub/Ai-camera/apps/backend/prisma/run-seed.js) (hardcodes `Admin@12345`).
  - Unused `apps/web/.env` duplicating backend secrets (`DATABASE_URL`, `JWT_SECRET`, `AI_ENGINE_KEY`, `S3_SECRET_KEY`, `SMTP_PASS`).
  - Duplicate ORM wrapper `apps/backend/src/prisma.service.ts` + `src/prisma.module.ts`, and orphaned `apps/backend/src/events/{events.controller.ts,events.service.ts,alerts.service.ts}`.
  - Unused mock/duplicate Python modules: `apps/ai-engine/src/advanced_ai.py`, `apps/ai-engine/src/train.py`, and stale `apps/backend/prisma.config.ts.bak`.
  - Unused TypeORM/PDF packages (`@nestjs/typeorm`, `typeorm`, `pdfmake`) from `apps/backend/package.json`.
  - Dead/unmounted web code & phantom WebGL dependencies: `apps/web/src/components/{Scene3D.tsx,AlertToast.tsx,ClientOnly.tsx,CustomCursor.tsx,evidence-export-button.tsx}` and `apps/web/src/store/index.ts` (if PDF export UI is desired on `/alerts`, trigger authenticated Axios blob download inline on `AlertDetailModal` matching `useDownloadRecording`, rather than keeping `window.open`).
  - Unused HLS FFmpeg routes (`/streaming/start`, `/streaming/stop`, `/streaming/hls/*`) in `StreamingController`/`StreamingService` — live views in `apps/web` stream JPEG frames via Socket.IO and zero web callers invoke `/streaming/*`. (Retain only SSRF-hardened `POST /streaming/test` or consolidate onto `CameraService.testConnection`.)
  - Broken standalone Dockerfiles (`docker/backend.Dockerfile`, `docker/web.Dockerfile`, `docker/ai-engine.Dockerfile`, `apps/web/Dockerfile`) in favor of root [Dockerfile](file:///c:/Users/PC/Documents/GitHub/Ai-camera/Dockerfile) + [apps/ai-engine/Dockerfile](file:///c:/Users/PC/Documents/GitHub/Ai-camera/apps/ai-engine/Dockerfile).
- **Bounded capabilities (no fake stubs):**
  - Restrict `EscalationStep.channel` to implemented transports (`email`, `webhook`); reject/remove unimplemented `sms` and `push` options rather than silently succeeding.
  - Replace hardcoded dashboard telemetry (`15 FPS`, `42ms`, `100% feed uptime`, `AI CORE ONLINE`, `All systems online`) with real `/system/ai-status` and database-derived values (or omit fields not measured).

---

## 3. Threat Model & Security Acceptance Criteria

| Threat / Vulnerability | Affected Boundary | Required Mitigation | Acceptance Criterion |
|---|---|---|---|
| **IDOR / Broken Auth Scoping** | `NotificationsController` (`req.user.id` -> `req.user.sub`) | Derive user ID exclusively from verified `JwtStrategy` payload (`req.user.sub`) and export `NotificationsService`. | Users can read/mark only their own notifications (`403` on cross-user ID; 0 cross-user leaks). |
| **Mass Assignment & Hash Leak** | `UsersController.update`/`invite`, `UsersService.create` | Replace inline body types with `class-validator` DTOs, disallow client password/OAuth fields on profile patch, omit `password` hash in responses, use `crypto.randomBytes`, revoke refresh tokens on deactivation/downgrade, block last-admin/self delete. | Sending `role`/`password`/`oauth_id`/`isActive` as non-admin returns `400`/`403`; user creation never returns `password`. |
| **Secret Exposure & SSRF** | `WebhooksController`/`Service`, `StreamingController`, `CameraCredentials` | Restrict `GET /webhooks` & `GET /webhooks/:id` to `ADMIN`, mask/omit `secret` & `headers`, validate outbound URLs against `http/https` + non-private/loopback/link-local DNS resolution (`127.0.0.0/8`, `169.254.0.0/16`, `10.0.0.0/8`, internal service hosts). | Non-admin `GET /webhooks` returns `403`; loopback/metadata/file URLs return `400` in webhook/RTSP tests. |
| **XSS / Arbitrary File Upload** | `StorageController` + `StorageService` | Require DTO + `@Roles(ADMIN, SECURITY_OPERATOR)`, restrict extensions strictly to raster `jpg|png|webp` matching image magic bytes, store relative path/key, serve authenticated snapshots (short-lived HMAC query token or HttpOnly session cookie). | `.svg`/`.html` uploads return `400`; unauthenticated `/api/storage/snapshot/*` returns `401`/`403`. |
| **Untrusted Model Pickle RCE & Zip Bomb** | `Detector`, `DatasetTrainer`, `TrainingService`, `weapon_specialist` | Enforce trailing-dot module prefix check (`ultralytics.nn.modules.`, `ultralytics.nn.tasks.`), SHA-256 + `weights_only=True` safe loading, regex `sop_name` validation in Python modules, Zip uncompressed size/ratio/path-traversal bounds, and remove arbitrary CLI `base_model` pass-through. | Path traversal (`../`), zip bombs, unpinned `.pt` checkpoints, and non-module globals raise explicit rejection errors. |
| **OAuth / Token / Open Redirect** | `GoogleStrategy`, `AuthController`, `login/page.tsx`, `src/proxy.ts` | Enforce `email_verified === true` in OAuth, exchange short-lived one-time code instead of query-string tokens, reject `//` & `/\` in `?next=`, enforce JWT expiration/presence in `src/proxy.ts`, call `POST /auth/logout` on UI sign-out, add `trust proxy`. | `?next=//evil.com` redirects to `/dashboard`; OAuth callback URL carries no JWT/refresh token. |
| **WebSocket RBAC & PII Broadcast** | `EventsGateway`, AI Engine socket client | Enforce role checks on `search_video`/`request_forecast`, validate `cameraId` UUIDs on room joins, avoid `server.emit` for privileged alerts/zone data (target authenticated web rooms only). | `VIEWER` cannot trigger CLIP search/forecast over WS; AI Engine sockets never receive web-bound broadcasts. |

---

## 4. Accessibility & UI/UX Requirements
- **Design Tokens & Typography:** Map all Tailwind v4 `@theme` color variables and define `.glass`, `.glass-panel`, `.font-mono-data`, and load `'Outfit'` font so dialogs, buttons, alerts, and cards meet WCAG 2.2 AA contrast cleanly.
- **Role-Accurate Controls:** Apply `canSee(item.minRole, userRole)` consistently to desktop sidebar, mobile drawer (`Header.tsx`), and page action buttons (`cameras`, `camera-groups`, `zones`, `alert-rules`, `escalation`, `webhooks`, `faces`, `alerts`).
- **Action Feedback & Reliability:** Add confirmation and error surfaces for destructive actions (`AlertDetailModal`, deletes, contact form removal/submission); replace raw UUID assignee input in `AlertDetailModal` with user lookup selection; keep `ZoneCanvas` interactive even when no live JPEG frame is present.

---

## 5. Measurable Quality & SLO Targets

| Gate / SLO Metric | Current Measured Baseline (Trunk) | Target Gate After Remediation |
|---|---|---|
| Backend ESLint (`npx eslint "{src,apps,libs,test}/**/*.ts"`) | **FAIL:** 1,392 problems (1,280 errors, 112 warnings) | **0 errors, 0 warnings** (`exit 0`) |
| Web ESLint (`npx eslint .`) | **FAIL:** 143 problems (77 errors, 66 warnings) | **0 errors** (`exit 0`) |
| Clean `npm ci && npm run build --workspace=web` | **BROKEN IN CLEAN ENV** (`three`/`@react-three/*` missing from lockfile) | **PASS** (`exit 0`, zero phantom deps) |
| Backend Unit Tests (`npm run test` in `apps/backend`) | 25 suites / 157 tests passing | **100% pass**, zero skipped assertions + new security/contract tests |
| Web Unit Tests (`npm run test` in `apps/web`) | 23 tests passing | **100% pass** + auth/proxy/socket/contract tests |
| AI Engine Unit Tests (`unittest discover -s tests`) | 124 tests passing (mocked natives) | **100% pass** + new SOP/concurrency/gate/CLIP/Forecast tests |
| Backend Analytics Queries (`hourly`/`daily`/`weekly`) | Full-table `findMany` in JS memory | SQL aggregation (`groupBy` / `date_trunc`), bounded lookback (`<= 366d`), `< 50 ms` locally against 10k seeded rows |
| AI Engine Async Event Loop Stalls | Synchronous OpenCV/NumPy/SciPy calls on event loop | CPU-bound frame work offloaded via executor; event-loop tick lag `< 25 ms` during 2-stream synthetic test |
| Live Container Boot & E2E Flow (`docker-compose`) | **UNPROVEN LOCALLY** (Docker/PostgreSQL absent on host) | Verified end-to-end on Docker + Postgres host before release (`NOT VERIFIED` locally until run there) |
