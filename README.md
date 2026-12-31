# Kheleo Core Backend

The central API for Kheleo's athlete identity, digital sports passports, tournament discovery, anti-sandbagging, free-agent matchmaking, Edge-AI drill ingestion, player-safety telemetry, Grassroots Talent Index (GTI), and scout discovery workflows.

The service is a NestJS 11 application running on Fastify. PostgreSQL/PostGIS stores durable and geospatial data, Redis supports idempotency, leaderboards, queues, and Socket.IO fan-out, and BullMQ runs matchmaking and GTI recalculation jobs.

## What the service implements

- Permanent athlete identity based on one-way government-ID hashes. Raw ID numbers are never persisted.
- Athlete sports passports with multi-sport records, physical attributes, GTI history, and scout visibility.
- Nearby tournament discovery through PostGIS, with a bounded Haversine fallback.
- Bracket-level GTI limits that reject both overqualified and below-tier entrants.
- Transactional, role-balanced free-agent team formation with realtime roster notifications.
- Signed Edge-AI drill submissions. Only derived scores and metrics are accepted; the API has no raw-video upload path.
- Signed wearable telemetry with warning and critical thresholds. A critical reading can pause an active match and emit `MATCH_PAUSE_ALERT`.
- Weighted GTI calculation, Redis leaderboards, regional heatmaps, and elite-talent scout alerts.
- RFC 7807 error responses, strict request validation, cursor pagination, response compression, and Redis-backed idempotency.

## Architecture

```text
Mobile and web clients        Edge-AI clients        Wearable gateway
          |                         |                       |
          +-------------------------+-----------------------+
                                    |
                         REST + Socket.IO
                                    |
                     NestJS 11 / Fastify API
             +----------------------+---------------------+
             |                      |                     |
     PostgreSQL 16 + PostGIS     Redis 7              BullMQ workers
     Prisma persistence,         idempotency,         matchmaking and
     spatial queries             rankings, pub/sub    GTI recalculation
```

The application is organized by domain under `src/modules`, with shared guards, filters, interceptors, and pagination types under `src/common`. Infrastructure adapters live under `src/infrastructure`.

## Technology stack

| Area                         | Implementation                                                           |
| ---------------------------- | ------------------------------------------------------------------------ |
| Runtime                      | Node.js 20+ and TypeScript 5                                             |
| API                          | NestJS 11 with Fastify 5                                                 |
| Validation and documentation | `class-validator`, `class-transformer`, OpenAPI/Swagger                  |
| Database                     | PostgreSQL 16, PostGIS 3.4, Prisma 6                                     |
| Cache and jobs               | Redis 7, BullMQ 5                                                        |
| Realtime                     | Socket.IO with the Redis adapter                                         |
| Authentication               | Locally issued JWTs; RS256 with a key pair or HS256 development fallback |
| Cryptography                 | Node.js `crypto` for government-ID hashing and HMAC verification         |

## Prerequisites

- Node.js 20 or newer
- pnpm 10.32.0 (pinned in `package.json`; Corepack selects this version)
- Docker with Docker Compose, or compatible PostgreSQL/PostGIS and Redis instances

## Local setup

1. Install dependencies and create the local environment file.

   ```bash
   pnpm install --frozen-lockfile
   cp .env.example .env
   ```

2. Replace the example secrets in `.env`. Never use the checked-in placeholder values outside local development.

3. Start PostgreSQL/PostGIS and Redis.

   ```bash
   docker compose up -d
   ```

4. Apply the committed baseline to an empty development database. Dependency installation already generates Prisma Client.

   ```bash
   pnpm prisma:deploy
   ```

   The baseline initializes all tables, PostGIS, coordinate synchronization triggers, and spatial indexes. It requires permission to create the PostGIS extension. Use `pnpm exec prisma migrate dev --name <migration_name>` for subsequent schema changes; preserve custom trigger and expression-index SQL when reviewing migrations. Existing databases created with `db push` need a reviewed baseline reconciliation before deployment, including renaming `venue_geom`/`location_geom` to `location` and installing the triggers and indexes. Do not mark the baseline applied until the database matches it.

5. Start the API.

   ```bash
   pnpm start:dev
   ```

The default API base URL is `http://localhost:3000/api/v1`. Interactive OpenAPI documentation is available at `http://localhost:3000/docs`.

## Environment variables

| Variable                        | Purpose                                                   | Development default                              |
| ------------------------------- | --------------------------------------------------------- | ------------------------------------------------ |
| `NODE_ENV`                      | Runtime environment and production security checks        | `development`                                    |
| `PORT`                          | HTTP and Socket.IO port                                   | `3000`                                           |
| `APP_NAME`                      | Application name                                          | `kheleo-core-backend`                            |
| `CORS_ORIGINS`                  | Comma-separated allowed browser origins                   | `http://localhost:3000`                          |
| `DATABASE_URL`                  | PostgreSQL connection string                              | See `.env.example`                               |
| `REDIS_HOST`                    | Redis host used by cache, queues, and realtime            | `localhost`                                      |
| `REDIS_PORT`                    | Redis port                                                | `6379`                                           |
| `REDIS_PASSWORD`                | Optional Redis password                                   | Empty                                            |
| `JWT_PRIVATE_KEY_PATH`          | RSA private key path                                      | `./keys/private.pem`                             |
| `JWT_PUBLIC_KEY_PATH`           | RSA public key path                                       | `./keys/public.pem`                              |
| `JWT_ACCESS_EXPIRY`             | Access-token lifetime in seconds or s/m/h/d/w duration    | `15m`                                            |
| `JWT_REFRESH_EXPIRY`            | Opaque refresh-token lifetime in the same duration format | `7d`                                             |
| `SUPABASE_JWT_SECRET`           | Optional additional HS256 JWT verification authority      | Empty                                            |
| `ADMIN_INVITE_CODE`             | Required invitation for SUPER_ADMIN registration          | Empty                                            |
| `IDENTITY_PEPPER`               | Secret pepper for government-ID hashes and HS256 fallback | Required in production if no RSA pair is present |
| `IDENTITY_SALT_VERSION`         | Government-ID hash domain version                         | `1`                                              |
| `DRILL_HMAC_SECRET`             | Shared secret for signed drill submissions                | Required in production                           |
| `TELEMETRY_SERVICE_HMAC_SECRET` | Shared secret for signed telemetry payloads               | Required in production                           |
| `BFF_PROXY_SECRET`              | Optional shared Next.js/backend key for signed client IPs | Domain-separated telemetry secret by default     |

JWT key files are optional in local development. If either configured key file exists, both must exist; the service then signs and verifies with RS256. Without the pair it uses `IDENTITY_PEPPER` as an HS256 secret. The current token lifetimes are 15 minutes for access tokens and 7 days for refresh tokens.

Generate a local RSA pair when testing the production-style JWT path:

```bash
mkdir -p keys
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out keys/private.pem
openssl rsa -pubout -in keys/private.pem -out keys/public.pem
```

## Commands

| Command                | Purpose                                   |
| ---------------------- | ----------------------------------------- |
| `pnpm start:dev`       | Start the API in watch mode               |
| `pnpm start:debug`     | Start watch mode with the Node debugger   |
| `pnpm build`           | Compile the NestJS application to `dist/` |
| `pnpm start:prod`      | Run the compiled application              |
| `pnpm format`          | Format TypeScript files under `src/`      |
| `pnpm prisma:generate` | Generate Prisma Client                    |
| `pnpm prisma:migrate`  | Create/apply a development migration      |
| `pnpm prisma:deploy`   | Apply committed migrations                |
| `pnpm test`            | Run the seven project spec suites         |

Run `pnpm build` before `pnpm start:prod`. The build emits `dist/main.js` and a compatibility shim at `dist/src/main.js`; both entrypoints start the same application. Build output excludes tests.

`GET /api/v1/health` is public and requires no headers. It returns `{ status, db, redis, uptime }` directly, with HTTP 200 for `status: "ok"` or HTTP 503 for `status: "degraded"`. Database and Redis probes run concurrently with a one-second deadline each; dependency results are `"ok"` or `"unavailable"`, and uptime is measured in seconds.

## Authentication and request integrity

Authentication is intentionally passwordless in this service. Public athlete registration accepts a phone number or email and may bind a government ID. Login requires the same verified contact plus the government-ID proof. The normalized ID is hashed with a versioned domain salt and `IDENTITY_PEPPER`; only the hash is stored.

If registration supplies a government ID already attached to the same contact, the existing permanent profile is reactivated and returned without changing its contacts or historical GTI. A matching ID with a different contact is rejected. Registration accepts `ATHLETE`, `ORGANIZER`, and `SCOUT`; organizers/scouts require a bound identity and remain UNVERIFIED pending administrator approval; `SUPER_ADMIN` requires a matching `adminInviteCode` and server `ADMIN_INVITE_CODE`. Other privileged roles cannot self-register.

Login, refresh, and authenticated HTTP requests reject deactivated accounts and identities marked `REVOKED` or `FLAGGED_DUPLICATE`. Deactivation also revokes stored refresh tokens. Token lifetimes follow `JWT_ACCESS_EXPIRY` and `JWT_REFRESH_EXPIRY`. Identity lookups try the configured salt version and version 1; new records store the configured version. Retain the identity pepper when changing the salt version.

When `SUPABASE_JWT_SECRET` is configured, registered users may authenticate with Supabase HS256 tokens alongside local RSA/HS256 tokens. The JWT subject must identify an existing backend user. Supabase email, phone, and matching `user_metadata.role` claims are mapped; the current database role controls authorization because user metadata is editable. Production register/login additionally require identityAccessToken from a confirmed Supabase contact session. Newly bound government IDs remain UNVERIFIED pending administrator approval.

Protected HTTP routes use:

```http
Authorization: Bearer <access-token>
```

All mutation routes wired through the idempotency interceptor require a key of 16 to 128 visible ASCII characters without spaces:

```http
Idempotency-Key: <unique-request-key>
```

Successful responses are cached for 24 hours per authenticated user, HTTP method, full URL including query string, and key. Public requests fall back to the device-signature header, then the caller IP (the BFF-signed client IP when present). Fingerprints sort JSON object keys recursively and preserve array order. Reusing a key in the same scope with a different body returns `409 Conflict`; a replay with the same body returns the cached response and `X-Cache-Lookup: IDEMPOTENT_HIT`. Concurrent duplicates receive `409 Conflict`; lock release atomically verifies the invocation's owner token. If Redis cannot store a completed response, it is kept in `idempotency_records` for 24 hours instead. If that also fails, the lock stays until it expires (5 minutes), so an immediate retry gets `409 Conflict` instead of running the mutation again.

Login and refresh still require idempotency keys and acquire request locks, but always execute credential/account checks rather than replaying cached token responses. Outreach checks scout visibility before cache lookup, including repeated requests after an athlete opts out.

`GET /users/profile` initializes an incomplete passport if necessary. Its birth date, gender, and primary sport remain `null` until supplied; `isProfileComplete` reports completion, and drafts default to scout visibility off. Apply the follow-up `20261105010000_allow_incomplete_passports` migration with `pnpm prisma:deploy`. The initial baseline migration is unchanged. Tournament and pool entry require a completed passport and a verified identity.

`POST /users/profile` and `PATCH /users/profile` upsert only the authenticated user's metadata and sport roles. Both accept camelCase and snake_case profile fields, including `sportRecords`/`sport_records`. Latitude and longitude are bounded to ±90 and ±180. Athlete writes cannot set verified metrics, earned badges, GTI, or match counters; existing scores and counters survive profile updates.

`GET /users/:id/dossier` returns complete chronological GTI history and triggers, physical statistics, the latest ten verified FULL/FULL_V2 signed drills with 12-character signature prefixes, monitored wearable aggregates, sport records, and the requesting scout’s private outreach history. Athletes may read their own dossier; scouts and federation/super admins may read others. Scouts require active, verified, searchable athletes. Scout opt-out also applies to legacy passport reads and outreach. `POST /scouts/dossiers/:athleteId/outreach` accepts `actionType: OFFER_TRIAL | SPONSORSHIP_INQUIRY | SHORTLIST_BOOKMARK`, optional notes and organizationName. It appends history transactionally and preserves shortlist state. Legacy outreachType TRIAL/SCHOLARSHIP remains supported. These actions record scouting interest; they do not deliver notifications or confirm an award.

### Example registration

```bash
curl --request POST 'http://localhost:3000/api/v1/auth/register' \
  --header 'Content-Type: application/json' \
  --header 'Idempotency-Key: register-athlete-0001' \
  --data '{
    "email": "athlete@example.com",
    "governmentId": {
      "idType": "AADHAAR",
      "idNumber": "0000 0000 0000"
    },
    "profile": {
      "dateOfBirth": "2005-06-15",
      "gender": "FEMALE",
      "primarySport": "CRICKET",
      "district": "Ghaziabad",
      "state": "Uttar Pradesh",
      "tierClassification": "TIER_2"
    }
  }'
```

The global validation pipe rejects unknown request fields. Successful controller responses normally use `{ "success": true, "data": ..., "timestamp": ... }`; errors use `application/problem+json` with RFC 7807-style fields.

## API overview

All routes below are under `/api/v1`.

| Method and route                                                          | Access                                                       | Purpose                                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `GET /health`                                                             | Public                                                       | Check database and Redis readiness                                     |
| `POST /auth/register`                                                     | Public + idempotency key                                     | Register an athlete or recover the matching permanent profile          |
| `POST /auth/login`                                                        | Public + idempotency key                                     | Authenticate with verified contact and government ID                   |
| `POST /auth/verify-government-id`                                         | JWT + idempotency key                                        | Bind a government ID to the current user                               |
| `POST /auth/verify-gov-id`                                                | JWT + idempotency key                                        | Alias supporting idType/idNumber, id_type/id_number, or gov_id         |
| `POST /auth/refresh`                                                      | Public + idempotency key                                     | Rotate a refresh token                                                 |
| `GET /auth/me`                                                            | JWT                                                          | Return the current JWT identity                                        |
| `GET /users/profile`                                                      | JWT                                                          | Return or initialize the authenticated user's passport                 |
| `POST /users/profile`                                                     | JWT + idempotency key                                        | Upsert the authenticated user's passport and sport roles               |
| `PATCH /users/profile`                                                    | JWT + idempotency key                                        | Patch the authenticated user's passport                                |
| `GET /users/:id/dossier`                                                  | Owner, scout, federation admin, or super admin               | Return historical scout dossier and own outreach history               |
| `GET /users/:id`                                                          | Owner or super admin                                         | Return user/contact data                                               |
| `PATCH /users/:id`                                                        | Owner or super admin + idempotency key                       | Update contact data                                                    |
| `DELETE /users/:id`                                                       | Owner or super admin + idempotency key                       | Deactivate an account                                                  |
| `GET /passport/:userId`                                                   | Owner, scout, federation admin, or super admin               | Return an athlete passport                                             |
| `POST /passport/:userId`                                                  | Owner or super admin + idempotency key                       | Create an athlete passport                                             |
| `PATCH /passport/:userId`                                                 | Owner or super admin + idempotency key                       | Update passport metadata                                               |
| `POST /passport/:userId/sports`                                           | Owner or super admin + idempotency key                       | Add or update a sport record                                           |
| `GET /passport/:userId/sports`                                            | Owner, scout, federation admin, or super admin               | List sport records with `limit` and `cursor_id`; respect scout opt-out |
| `GET /tournaments/nearby`                                                 | Public                                                       | Find open tournaments by `lat`, `lng`, and `radius_km`                 |
| `GET /tournaments`                                                        | Public                                                       | List by sport, status, organizer_id, cursor_id, and limit              |
| `GET /tournaments/:id`                                                    | Public                                                       | Return tournament details and brackets                                 |
| `POST /tournaments`                                                       | Organizer/admin + idempotency key                            | Create an open tournament                                              |
| `PATCH /tournaments/:id`                                                  | Owning organizer or federation/super admin + idempotency key | Update tournament metadata and registration dates                      |
| `DELETE /tournaments/:id`                                                 | Owning organizer or federation/super admin + idempotency key | Delete a tournament                                                    |
| `GET /tournaments/:tournamentId/brackets`                                 | Public                                                       | List brackets with cursor pagination                                   |
| `POST /tournaments/:tournamentId/brackets`                                | Organizer/admin + idempotency key                            | Create a bracket                                                       |
| `PATCH /tournaments/:tournamentId/brackets/:bracketId`                    | Owning organizer or federation/super admin + idempotency key | Update a bracket                                                       |
| `DELETE /tournaments/:tournamentId/brackets/:bracketId`                   | Owning organizer or federation/super admin + idempotency key | Delete a bracket                                                       |
| `POST /tournaments/:tournamentId/brackets/:bracketId/register`            | JWT + idempotency key                                        | Register after GTI anti-sandbagging checks                             |
| `POST /tournaments/:tournamentId/brackets/:bracketId/free-agents/join`    | JWT + idempotency key                                        | Join the role-balanced pool                                            |
| `DELETE /tournaments/:tournamentId/brackets/:bracketId/free-agents/leave` | JWT + idempotency key                                        | Leave a queued pool entry                                              |
| `GET /tournaments/:tournamentId/brackets/:bracketId/free-agents/status`   | JWT                                                          | Return queue position or formed roster                                 |
| `POST /drills/submit`                                                     | JWT + drill HMAC + idempotency key                           | Store derived drill metrics and enqueue GTI recalculation              |
| `POST /safety/telemetry-webhook`                                          | Athlete JWT or device HMAC + idempotency key                 | Evaluate wearable telemetry                                            |
| `POST /gti/recalculate/:athleteId`                                        | Athlete self or federation/super admin + idempotency key     | Recalculate GTI                                                        |
| `GET /gti/rank/:sport/:athleteId`                                         | Public                                                       | Return global or district leaderboard rank                             |
| `GET /scouts/feed`                                                        | Scout/federation/super admin                                 | Return cursor-paginated prospects                                      |
| `GET /scouts/alerts`                                                      | Scout/federation/super admin                                 | Return up to 50 recent alerts                                          |
| `PATCH /scouts/alerts/:id/acknowledge`                                    | Scout/federation/super admin + idempotency key               | Acknowledge an alert                                                   |
| `POST /scouts/dossiers/:athleteId/outreach`                               | Scout/federation/super admin + idempotency key               | Append trial/sponsorship/bookmark history                              |
| `GET /heatmaps/regional`                                                  | Public                                                       | Return state-qualified district aggregates, centroid, and is_complete  |

Additional operational and admin routes:

| Method and route                                                            | Access                                                           | Purpose                                                                                            |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET /safety/alerts`                                                        | Owning organizer, assigned umpire, super admin                   | Filter by tournament_id, bracket_id, severity, cursor, limit                                       |
| `PATCH /safety/alerts/:id/acknowledge`                                      | Same + idempotency key                                           | Acknowledge a safety alert                                                                         |
| `POST /safety/matches/:matchId/resume`                                      | Same + idempotency key                                           | Resume after all critical alerts are acknowledged                                                  |
| `POST /tournaments/:tournamentId/brackets/:bracketId/matches/record-result` | Owning organizer, assigned umpire, super admin + idempotency key | Record verified participants and winners                                                           |
| `GET /gti/leaderboards`                                                     | Public, opted-in active verified athletes only                   | optional sport/ALL, scope=NATIONAL/STATE/DISTRICT, state, district, tier, gender, cursor_id, limit |
| `GET /admin/dashboard`                                                      | Federation/super admin                                           | KPIs and dependency health                                                                         |
| `GET /admin/users`, `PATCH /admin/users/:id/status`                         | Federation/super admin; mutation needs idempotency key           | Paginated role/verification management                                                             |
| `GET /admin/tournaments`, `PATCH /admin/tournaments/:id/status`             | Federation/super admin; mutation needs idempotency key           | Global moderation                                                                                  |
| `GET /admin/audit-logs`                                                     | Federation/super admin                                           | Append-only integrity snapshots                                                                    |

Admin user status bodies accept `isActive`, `role`, and `verificationStatus`. Approval requires an existing government identity record; the API cannot invent identity evidence. User governance on both /governance and the legacy /status route requires SUPER_ADMIN; federation administrators retain reads and tournament moderation. The last active super administrator is protected. Tournament moderation bodies accept `action: APPROVE | FEATURE | SUSPEND | CLOSE`; FEATURE also accepts `featured` (default true). Suspension stores `SUSPENDED`, blocks organizer edits and participation, and removes featured status. APPROVE requires a draft or suspended tournament whose registration deadline is still open. Management lists accept `cursor_id` (or legacy cursor) and limit 1–100; users also accept role/isActive/verificationStatus, tournaments status, and audit logs category/severity plus legacy action/resource/userId filters. Lists return standard cursor metadata with nextCursor retained.

Use Swagger together with the contracts above for request schemas.

## Signed ingestion

### Drill submissions

`POST /drills/submit` requires a JWT, `Idempotency-Key`, and a 64-character hexadecimal `X-Drill-Signature`. Headers are trimmed and normalized to lowercase before persistence and replay checks. Sign with `DRILL_HMAC_SECRET` using:

```text
<authenticated-user-id>:<sport>:<drill_type>:<form_score>:<frames_analyzed>:<JSON.stringify(flaw_flags ?? [])>:<timestamp>
```

Send `X-Drill-Signed-Fields: full` to prohibit legacy downgrade. This format requires an empty/omitted joint summary. For joint summaries, use `full-v2`: HMAC the recursively key-sorted canonical JSON object with keys `athlete_id, sport, drill_type, form_score, frames_analyzed, flaw_flags, joint_angles_summary, timestamp`, retaining array order and defaulting flags to `[]` and joints to `{}`. The stored signature version distinguishes FULL/FULL_V2 from LEGACY.

The timestamp may be Unix seconds or milliseconds and must be within 300 seconds. Athlete identity must match the JWT, sport must be a SportType, frames must be integer 1–18000, flags must be strings, and joints must be an object. Bowling/batting/wicket, smash/drop, and strike/dribble must match Cricket, Badminton, and Football respectively.

In production, full/full-v2 signing is required by default. For local compatibility, four-field `<user-id>:<drill_type>:<form_score>:<timestamp>` signatures remain accepted under these bounds without the full-signing header. They authenticate the identity, drill, and score; they cannot authenticate added metadata. These records store `metadataVerified=false` and do not count as fully verified drills in admin KPIs. Migrate signers to full/full-v2 for metadata integrity.

### Safety telemetry

`POST /safety/telemetry-webhook` requires `Idempotency-Key` plus either an athlete JWT matching `athlete_id`, or `X-Device-Signature` containing the HMAC-SHA256 of the JSON request body signed with `TELEMETRY_SERVICE_HMAC_SECRET`. The required timestamp must be within 300 seconds. Bounds are heart_rate 20–260, spo2 50–100, and skin_temperature 25–45. JWT telemetry is an authenticated self-report, not hardware attestation. Browser packets labeled `source: BLE` or `SIMULATOR` require both athlete JWT and device HMAC. Sessions/alerts persist source and `baseline_fields`; a heart-rate-only strap uses labeled defaults `spo2: 98`, `skin_temperature: 36.8`. Simulator packets may carry authorized competition context and exercise the same safety thresholds.

Telemetry levels are evaluated as follows:

| Severity | Condition                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------ |
| Critical | Heart rate `> 195`, SpO2 `< 90`, or skin temperature `> 39.5`                                    |
| Warning  | Heart rate `> 185`, SpO2 `< 93`, or skin temperature `> 38.5`, when no critical condition exists |
| Normal   | No threshold is breached                                                                         |

Critical telemetry with an active match checks actual roster membership and supplied parent context before moving WARMUP/LIVE to PAUSED_SAFETY. Missing parent IDs are filled from the match. Only a real match transition records matchPaused=true. Every critical reading emits a room-scoped MATCH_PAUSE_ALERT. Standalone critical telemetry records a CRITICAL_ALERT without inventing a paused match. Context without match_id requires confirmed registration. Resume requires owning organizer/assigned umpire/federation or super-admin authority, acknowledgement of all outstanding critical alerts, and explicit medical clearance confirmation with a note. Acknowledgement persists the medical-check note and dispatch confirmation; these are staff operational assertions, not clinical certification or an emergency dispatch service.

## GTI and talent discovery

The composite Grassroots Talent Index is clamped to the range 0–100:

```text
GTI = 0.35 × biomechanical score
    + 0.25 × wearable/training consistency score
    + 0.40 × verified match-performance score
```

Component reads and composite/history writes run in one serializable transaction; recalculation never writes component snapshots back. Wearable consistency awards five points per distinct UTC monitored day in the last 30 days, capped at 100. Repeated packets on the same day cannot inflate the score. Drill submissions maintain the running biomechanical average inside a serializable transaction.

Verified result bodies contain winnerAthleteIds, participantAthleteIds, and optional matchId. With a match, full rosters and a complete winning team must agree with the active unpaused match. Without a match, owner/super-admin reports require confirmed bracket registration. Counters update per sport; primary-sport performance is `min(100, 80 * winCount/totalMatches + 5 * min(winStreak,4)) * bracket.maxGti/100`. A durable result ledger prevents replaying the same match or idempotency key after cache expiry. A bracket in an IN_PROGRESS tournament is required.

GTI jobs follow DRILL_SUBMISSION, WEARABLE_SYNC, and MATCH_COMPLETED. GTI responses and history retain evidence/provisional fields. The gti-v2 calculation verifies stored drill, wearable-session, and sport-specific match-result evidence inside the transaction; missing evidence marks the composite provisional and blocks scout outreach. A new unacknowledged scout alert is created for fully evidenced, active, verified, opted-in athletes at GTI >=85 in rural/underrepresented or RURAL/TIER_3/TIER_2 categories. ScoutAlertsProcessor consumes scout-alerts and checks current visibility/account/score before emitting.

Biomechanical Form uses a 0–100 component scale. Without real BLE or device-HMAC telemetry received within 24 hours, its effective score is capped at **35 points** (the separate standard GTI weight remains 35%). Recent hardware unlocks the measured score up to 100; it does not award points. Unlabeled athlete-JWT and simulator packets cannot unlock or extend hardware eligibility. `hardware_observed_at` records server receipt independently of daily simulator activity. Original drill measurements remain unchanged, allowing the score to recover after reconnecting. The `athlete_score_policy` view applies the rule to existing accounts and expired connections, including passports, ranking and scout queries, and competition eligibility before background recalculation completes. Deployment queues durable GTI refreshes for existing profiles. New unmeasured players start at **0** for GTI and every component; a safety alert alone does not make a player measured. Genuine measured zero scores remain valid.

Redis stores global, state, legacy district, and state-qualified district ZSETs. Membership tracking removes old sport/geography keys after profile changes or opt-out/deactivation. Leaderboards return rank, athleteId, district, state, sport, gti, biomechanicalScore, wearableScore, matchPerformanceScore, nextCursor, and source (redis/database). State is required for STATE/DISTRICT scope and district for DISTRICT scope. Cursors are bound to scope. Cache pages validate current eligibility/scores and fall back to a database window query when unavailable/incomplete/stale. Heatmaps group by state and district and use current_gti when gti is zero.

## Administrative governance and categorized security evidence

Apply `20261106030000_admin_security_ledger` before deployment. It adds category/severity, actor and target IDs, summary, IP hash, and an indexed query path to the existing append-only ledger. Backfill and trigger installation are transactional; UPDATE, DELETE, and TRUNCATE protections remain active after commit. Successful legacy events remain SYSTEM_EVENT, distinct from rejected security events. Actor IDs have no cascading foreign key and survive account deletion.

| Endpoint                                  | Authorization and behavior                                                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/dashboard`                    | SUPER_ADMIN/FEDERATION_ADMIN; six executive totals plus measured subsystem diagnostics                                                       |
| `GET /admin/users`                        | Both administrator roles; role/isActive/verificationStatus filters and cursor pagination                                                     |
| `PATCH /admin/users/:id/governance`       | SUPER_ADMIN only; role, activity, or bound-identity verification; revokes refresh families, disconnects sockets, resyncs indexes, and audits |
| `GET /admin/tournaments`                  | Both administrator roles; global status-filtered directory                                                                                   |
| `PATCH /admin/tournaments/:id/moderation` | Both administrator roles; explicit status, featured placement, or suspension; audits each change                                             |
| `GET /admin/audit-logs`                   | Both administrator roles; category/severity filters and immutable record projections                                                         |

Legacy user/tournament `/status` aliases remain. User governance cannot revoke the last active super administrator or approve a missing identity record. Suspended and terminal events cannot remain featured; terminal events cannot reopen. Dashboard safety-pause and sandbagging counters use retained audit evidence. Staff totals include pending/inactive staff accounts; verified-athlete counts require active verified identities.

Automatic security categories cover duplicate government identity detection, tampered/stale drill submissions, over-ceiling registration blocks, actual critical safety pauses, role governance, and tournament moderation. Authenticated HMAC rejections persist before the 403 response, including a keyed IP hash and reason code. The ledger excludes government identity hashes, raw drill payload/signatures, and raw medical vitals. The API excludes legacy raw IP/user-agent columns. Unknown historical identity actors remain unattributed.

Private diagnostics probe PostgreSQL, PostGIS, Redis, and BullMQ queues with bounded waits. Queue responses include paused/unreachable state, counts, and measured latency; they do not assert worker throughput. Failed probes use null latency/counts. The public health response remains backward compatible.

## Scout intelligence and regional policy

Apply `20261106020000_scout_intelligence` before deploying. It adds organization/private outreach history and daily wearable sample counts/sums, including simulator and SpO₂-default provenance. Existing latest outreach state is backfilled as a legacy snapshot. Historical wearable sessions retain unknown averages because abnormal alerts do not represent all monitored samples.

Leaderboards return `{ success, scope, total, next_cursor, has_more, data }`. Detailed snake_case rows include profile/athlete IDs, pseudonymous display name, state/district, demographic classification, primary sport/role, three component scores, GTI, win rate, and match count. Legacy camelCase fields and opaque cursor remain available. UUID `cursor_id` refers to the last profile. Core ranks use effective GTI descending and athlete UUID descending consistently in Redis and SQL. Scout feed uses currentGti descending and profile UUID ascending.

Redis membership indexes cover primary sport and ALL under `leaderboard:global`, `leaderboard:state`, and `leaderboard:district:<state>:<district>`. Existing unqualified district keys are maintained for compatibility but are not used by scoped lists. Profile changes, opt-out, deactivation, and GTI recalculation remove previous memberships. Database validation prevents stale Redis entries from exposing ineligible athletes; demographic filters and cache misses fall back to ranked SQL.

Heatmaps group state and district with identical effective-GTI selection in PostGIS and Prisma fallback. The response is bounded to 500 groups; `is_complete=false` explicitly reports truncation.

## Organizer operations and confidential safety wall

Apply migration `20261106010000_organizer_operations` with `pnpm prisma:deploy`. It adds latest tournament vitals, medical-check notes/dispatch confirmations, and named result summaries.

All organizer listing/read endpoints require ORGANIZER, FEDERATION_ADMIN, or SUPER_ADMIN. Organizers are restricted to owned tournaments; administrators can access all events. Mutations require an idempotency key.

| Endpoint                                                              | Behavior                                                                                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /tournaments/organizer/summary`                                  | Active event count, distinct registered athletes, configured INR prizes, formed free-agent teams, open safety alerts               |
| `GET /tournaments/organizer/mine`                                     | Cursor-paginated owned event directory                                                                                             |
| `GET /tournaments/:tournamentId/brackets/:bracketId/registrations`    | Paginated team/athlete rosters with current GTI and identity status                                                                |
| `GET .../free-agents/pool`, `POST .../free-agents/process`            | Scoped queue projection and immediate real matchmaking pass                                                                        |
| `GET /tournaments/:tournamentId/sandbagging-logs`                     | Persisted SANDBAGGING_DETECTED audit events, written after rejected transactions roll back                                         |
| `POST /tournaments/:tournamentId/brackets/:bracketId/matches/results` | Named verified result with disjoint winner/loser athlete IDs and JSON score summary; updates counters and enqueues GTI             |
| `GET /safety/tournaments/:tournamentId/vitals`                        | Paginated registered active athletes, latest source-labeled snapshot or AWAITING_READING, active critical alerts, and match states |
| `GET /safety/tournaments/:tournamentId/alerts`                        | Paginated durable incident history                                                                                                 |

Tournament `rulesConfig` and bracket `config` support canonical `roleQuotas` and `{ first, second, third }` prize breakdowns. Counts must sum to event team size; prize totals cannot exceed event prize pool. The matchmaker uses bracket quotas, then event quotas, then sport defaults. Existing tournament/bracket PATCH and DELETE endpoints enforce parent ownership transactionally.

Acknowledgement requires `{ medicalCheckNote, medicalCheckDispatched: true }`. Resume requires `{ medicalClearanceConfirmed: true, medicalClearanceNote }`, an actual PAUSED_SAFETY state, and no unacknowledged critical incidents. Repeated critical telemetry updates the open incident; latest normal snapshots remain separate from incident history. Older snapshots cannot overwrite more recent observations.

## Realtime events

Both namespaces authenticate the handshake before connection using auth.token, an Authorization Bearer header, or query.token. JWT algorithms/keys and account state match HTTP authentication. Invalid clients are rejected/disconnected immediately; token expiry and account status changes disconnect established clients. Authenticated sockets automatically join user:<sub>, athlete:<sub>, and role:<role>; scouts and federation/super admins additionally join scouts. Competition-room subscriptions require owning organizer, assigned umpire, administrator authority, or confirmed participant membership. Athlete-room subscriptions are self-only. Competition safety events (`VITALS_UPDATED` and `MATCH_PAUSE_ALERT`) emit only to private `safety:tournament`, `safety:bracket`, and `safety:match` room unions, joined after staff authorization. Normal participant rooms and global role rooms receive no medical events. Standalone critical alerts target only the affected athlete. Roster events go only to the matched members' own `user:<sub>` rooms, never to the shared bracket room, and show each member's profile name instead of contact details.

| Namespace         | Client subscriptions                                            | Server events                                            |
| ----------------- | --------------------------------------------------------------- | -------------------------------------------------------- |
| `/ws/matchmaking` | `join:user`, `join:bracket`                                     | `ROSTER_FORMED`                                          |
| `/ws/events`      | `join:match`, `join:athlete`, `join:tournament`, `join:bracket` | `MATCH_PAUSE_ALERT`, `GTI_UPDATED`, `SCOUT_TALENT_ALERT` |

Redis backs the Socket.IO adapter so events can fan out across application instances.

## Tournament and matchmaking rules

Tournament/bracket create and patch bodies accept camelCase and snake_case fields. GTI bounds must satisfy `0 <= minGti <= maxGti <= 100`; fees and prize pools cannot be negative. Capacity must be at least two, and team size must be between one and thirty. Registration deadlines, starts, and ends must be valid ISO dates in that order. Partial updates validate the combined persisted and supplied values. Bracket GTI bounds and `maxTeams` must fit within the parent tournament, and cannot be reduced below or outside existing confirmed registrations. Tournament/bracket mutations check the parent tournament owner inside their serializable transaction; federation and super admins can manage other organizers' events.

Bracket registration and pool joins read current profile GTI, verified identity, bracket bounds, tournament status, and registration deadline inside the same serializable transaction as their writes. Serialization retries repeat those checks. Both above-ceiling responses contain `suggestedBracketId` and `suggestedBracketTier`, or null when no bracket contains the score. Team registration additionally checks tournament membership, captain authority, complete verified rosters, and current roster mean GTI.

Pool leave uses a conditional QUEUED-to-CANCELLED update, so a worker claim cannot be overwritten. Matchmaking reads the complete eligible queue in batches, searches primary/secondary-role assignments and alternative rosters within the mean-GTI bounds, and prevents duplicate athletes. Each formed team stores its captain and emits one roster event after commit. One job continues forming teams until no valid roster or capacity remains. Exact GTI-constrained roster search can take more work for large or difficult pools; it has no arbitrary candidate-prefix or search-attempt cutoff.

Nearby results return `{ data, next_cursor, has_more }`, ordered by unrounded distance, then UUID. Legacy frontend clients can still decode arrays. Pass the returned `next_cursor` as `cursor` with the same search coordinates, radius, and sport; an invalid or out-of-search cursor returns 400. PostGIS computes the cursor distance before applying this ordering. The Haversine fallback scans SQL bounding-box pages (including antimeridian and pole handling), calculates distances, and retains only the nearest requested results in memory. Its spherical distances are approximate compared with PostGIS geography distances.

## Audit persistence

Apply `20261105020000_security_measured_gti_admin` with `pnpm prisma:deploy`. It adds wearable sessions, verified results, drill signature provenance, safety acknowledgement/context, and moderation fields. Database triggers capture drill submissions, identity relink attempts, registrations, actual safety pauses, and verified results as audit snapshots; blocked duplicate registrations and admin actions are also logged. Existing evidence is backfilled, with historical pauses lacking match context marked as unconfirmed. Audit UPDATE, DELETE, and TRUNCATE are rejected, and historical actor IDs survive account deletion. Audit snapshots omit raw government IDs, identity hashes, and medical vitals.

## Quality checks

```bash
pnpm exec prisma validate
pnpm exec tsc --noEmit
pnpm test
pnpm build
```

The migration suite executes the committed migration chain in embedded Postgres/PostGIS (PGlite), including geometry/audit triggers, foreign keys, spatial indexes, and production discovery/heatmap/leaderboard SQL. HTTP tests use real controllers, validation, guards, JWT verification, and services with database/cache/queue doubles, including retry injection and measured GTI pipelines. Socket tests use actual loopback Socket.IO connections for anonymous rejection, room access, and deduplicated delivery. Health tests inject dependency failures. These checks do not establish native PostgreSQL/Redis connectivity, a live Supabase session, or full application startup; verify those against the deployment services.

## License

Private and unlicensed. See `package.json`.

## Reliability and rollout notes

- Durable outbox delivery/retry intents, production contact proof, pending identity approval, administrative recovery blocking, Redis URL/TLS/ACL settings, and Data API isolation are enabled. Apply all committed migrations before startup.
- Queue/event recovery is at least once; clients should reconcile with durable REST state and deduplicate recovered event IDs or business IDs. Scout alert lists retain their array response and accept `cursor_id`/`limit` with `X-Next-Cursor` for the next page. Registration never marks fees paid without settlement.
- `POST /api/v1/auth/logout` revokes all refresh families in a serializable transaction. Refresh rotation and successor issuance are atomic; inactive/revoked/duplicate identities cannot authenticate or refresh.
- `/auth/verify-gov-id` aliases `/auth/verify-government-id`. `GET/POST/PATCH /users/profile` targets the authenticated passport. `biomechanicalScore` is returned directly.
- Nearby discovery returns `{ data, next_cursor, has_more }`, ordered by exact distance then UUID on both spatial and fallback paths. Clients should follow `next_cursor` until `has_more` is false.
- Clients use `FULL_V2` canonical drill signatures covering sport, frame count, flags, joint summaries, timestamp, athlete, calibration version, and pose digest. Unique `(athlete_id, client_pose_digest)` prevents awarding the same pose series again with a new timestamp.
- Apply `20261106000000_telemetry_provenance` with `pnpm prisma:deploy` before deploying. It adds BLE/simulator provenance, baseline labels, and pose-digest replay protection.
- Run the complete embedded PostGIS/PGlite test suite on Node 24. CI checks the Node 22 application build, compiled probes, native PostGIS/Redis integration, and container separately; the full pinned WASM test suite runs on Node 24.

Scoring policy 1.0.0 is an engineering reference policy. These changes do not provide camera/device attestation, physical-sensor certification, or medical validation.
