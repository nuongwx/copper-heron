# Booking scheduler

A booking API for workshop appointments. It books a bay and a qualified technician for a car at a dealership without double-booking under concurrency, explains refusals with nearer free times, and shows its own behaviour through request IDs, Server-Timing headers, metrics and traces.

The backend is the layer built in full: API, database, booking rules, concurrency control and observability. The client side is covered by the OpenAPI UI at `/docs`, a runnable `.http` walkthrough, a race script and `curl` examples, all of which work without any front end. On top of that sits a thin staff web app with a debug pane, added as a convenience client and a way to watch requests, not as a full front end.

## What is in the repo

| Path                    | What it is                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `apps/api`              | Fastify 5 API on Node 26, Kysely and Postgres 18; migrations, seed data, booking core, telemetry |
| `apps/web`              | Thin one-page staff client: booking form, day board, debug pane                                  |
| `packages/contract`     | Zod schemas and error codes shared by the API and the web app                                    |
| `compose.yaml`          | Postgres, a one-shot migrate and seed, the API (serving the web app), Jaeger, Prometheus         |
| `docs/walkthrough.http` | A runnable tour of the API                                                                       |
| `docs/openapi.json`     | The generated OpenAPI document; `pnpm verify` fails if it drifts from the code                   |

## Prerequisites

- Node 26 (`.nvmrc`) and pnpm 12.29.0 (`npm i -g pnpm@12.29.0`; Node 26 ships no corepack).
- Docker with Compose. The test suite starts Postgres through Testcontainers, so it needs Docker too.
- If your Docker socket is a proxy that cannot bind-mount local paths or that drops connections under load (for example a socat bridge to Docker Desktop on WSL), point the tools at the engine's socket directly:

  ```sh
  export DOCKER_HOST=unix:///var/run/docker.sock
  ```

## Run it

```sh
docker compose up --build
```

Compose builds one image, runs migrations and seed data, then starts the API. Everything listens on 127.0.0.1 only.

| URL                                    | What                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| http://127.0.0.1:3000/docs             | OpenAPI UI (JSON at `/docs/json`)                                                       |
| http://127.0.0.1:3000/health, `/ready` | Liveness; readiness (database reachable and migrations current)                         |
| http://127.0.0.1:16686                 | Jaeger. A request's trace is at `/trace/<x-request-id>`: the request ID is the trace ID |
| http://127.0.0.1:9090                  | Prometheus, scraping the API's metrics on its internal port 9464                        |
| http://127.0.0.1:3000                  | The staff web app (optional; see below)                                                 |

The seed data has two dealer groups and three dealerships (two in `Europe/London`, one in `Asia/Ho_Chi_Minh`), with bays, technicians, shifts, a technician absence, a bay outage and a closure day. Staff members: Riley (two London dealerships), Sam (one), Linh (Ho Chi Minh). Only one technician and one bay can do a wheel alignment at Riverside, so an alignment slot has capacity 1.

`docker compose run --rm migrate` needs the image, so run `docker compose up --build` first. If you created a local database from an earlier version of this repo, recreate it: `docker compose down -v`.

### Who is asking: the dev stand-in header

Staff login is not built yet. In its place every `/api` request carries `x-dev-staff-id: <seeded staff UUID>`; the web app's staff picker sends it. The seeded ids are Riley `80000000-0000-4000-8000-000000000001`, Sam `…0002`, Linh `…0003`:

```sh
curl -H 'x-dev-staff-id: 80000000-0000-4000-8000-000000000001' http://127.0.0.1:3000/api/dealerships
```

Without the header, or with an unknown id, every `/api` request answers 401. The API accepts the header only when `DEV_STAND_IN_AUTH=true` and refuses to start if that is set with `NODE_ENV=production`. Audit entries and logs take "who" from it, so a real login later only swaps the source.

### Database users

- `app` (`DATABASE_URL`): what the API uses. It can select, insert and update; it cannot delete, truncate or change the schema, and it cannot write the migration bookkeeping tables.
- `owner` (`MIGRATION_DATABASE_URL`): migrations, seed and reset only. The API never receives it.

## See the backend work

Everything in this section runs against the API alone; the web app is not needed.

### Explore the API

Open http://127.0.0.1:3000/docs to read every route with its request and response shapes and error answers; the same document is in `docs/openapi.json`. Send requests with `curl` and the `x-dev-staff-id` header above (the OpenAPI document does not declare that dev-only header).

### Walk through the API

```sh
apps/api/node_modules/.bin/httpyac send docs/walkthrough.http --all
```

Run it with Node 26 on `PATH`: the date-picking script uses `Temporal`.

Fourteen requests in order: health, reference data, availability, a booking, its replay, a reused key with a different body, a refusal with alternatives, the same car at another dealership, a DST-gap time, a Sunday (closed), a cancel and its repeat, and availability again.

### Race twenty bookings at one slot

With `docker compose up` running (the API on :3000, the database published on 127.0.0.1:55432):

```sh
pnpm --filter @app/api race -- --n 20 --base http://localhost:3000 --staff 80000000-0000-4000-8000-000000000001 --service alignment
```

It reads the free starts for the next weekday that has one, fires 20 bookings at the first start at once, prints created / refused / busy per request with request IDs, then checks the database for overlaps. It exits non-zero unless created equals capacity and overlaps are zero. `DATABASE_URL` overrides the database it checks.

### Follow one request into its trace

Every response carries `x-request-id`, and the request ID is the trace ID:

```sh
curl -si http://127.0.0.1:3000/health | grep -i x-request-id
```

Open http://127.0.0.1:16686/trace/<that id> in Jaeger to see the request's spans (HTTP, database queries, and for a booking the transaction, each lock and each candidate). Responses also carry `Server-Timing: db;dur=…, lock;dur=…` in the compose stack, and Prometheus at http://127.0.0.1:9090 has the booking counters and lock-wait histograms.

## The web app and debug pane

http://127.0.0.1:3000 serves a thin one-page staff client: pick who you are acting as, book with free-start quick picks, see refusals with alternatives, and cancel from the day board (bays or technicians, dealership-local times). Dates and times are entered as `YYYY-MM-DD` and 24-hour `HH:mm` in the dealership's time.

The debug pane beside it has a request inspector (each call's request ID, timing and error body) and a race button that fires N parallel bookings at one start and shows created / refused / busy and whether created equals capacity. Browsers open at most six connections to one host, so the in-browser race is less simultaneous than the script.

## Develop locally

Stop the full compose stack first (`docker compose down`); the dev API also uses port 3000.

```sh
pnpm install
pnpm build:contract              # the API scripts import the built contract
docker compose up -d db          # Postgres on 127.0.0.1:55432
pnpm --filter @app/api db:migrate
pnpm --filter @app/api db:seed
pnpm dev                         # contract watch, API on :3000 (tsx), web on Vite with /api proxied
```

Open the web app at http://localhost:5173 (Vite). In dev the API on :3000 serves only `/api`, `/docs`, `/health` and `/ready`.

`.env.example` lists the settings with their dev values; nothing reads a `.env` file, the package scripts and compose set them. `ALLOW_DB_RESET=true pnpm --filter @app/api db:reset` empties every table (it refuses without the flag and always under `NODE_ENV=production`). `SERVER_TIMING=true` adds `Server-Timing: db;dur=…, lock;dur=…` to responses.

## Tests

```sh
pnpm verify
```

Typecheck, lint, all tests, format check and two drift checks: the OpenAPI document (`pnpm --filter @app/api openapi:write` regenerates it) and the database types in `apps/api/src/db/generated.ts`, which are generated from the migrations on a throwaway Postgres (`pnpm --filter @app/api db:types` regenerates them after a migration change; it needs Docker and a built contract). CI runs the same on every pull request.

| Suite                                  | What it proves                                                                                                                                                                                           |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contract`                    | Request shapes: local dates and times, VIN format and the US check digit, contact rules                                                                                                                  |
| `apps/api` unit                        | Time rules (DST gaps and overlaps, windows, grid, hours), day model and free starts, matching and normalising, lock keys, deadlines                                                                      |
| `apps/api` integration (real Postgres) | Exclusion constraints and composite keys, database privileges, booking, refusals and alternatives, replays of duplicate requests, cancel, day board, no personal data in logs or traces                  |
| `apps/api` concurrency                 | Twenty parallel bookings at one slot give exactly one winner; capacity is respected and not lost; booking against cancel and against blocked time in both orders; duplicate keys book once; no deadlocks |
| `apps/web`                             | Duplicate-request key handling (no double booking on double submit, timeout or retry), dealership-local time regardless of browser zone, inspector and race button                                       |

How to read the concurrency tests:

- They run with 30 s test limits (booking deadline, lock wait, pool connect) so a slow machine cannot turn a refusal into a busy answer. Under the real limits (5 s deadline, 2 s lock wait) they were also run 10 times: 120 of 120 passed with 0 busy answers; the slowest booking took 1.2 s against the 2 s lock wait, about 1.7× headroom.
- The "booking against blocked time" race uses a test-only writer that follows the designed lock order. The endpoint for blocking time is designed, not built.
- The dealership lock is the main guard against double booking. The overlap check after each run is a backstop: the database's exclusion constraints make it impossible for it to find anything.

The API tests run under `TZ=Pacific/Kiritimati` so nothing passes by relying on the machine's zone. `API_TEST_MAX_WORKERS` (default 4) limits parallel test files.

## Known limits

- **Performance** was measured on one laptop with a stand-in load: p95 latency 47 ms at about 10 requests per second and 192 ms at 173 requests per second. Two API instances and PgBouncer 1.26.2 were tested; older PgBouncer versions were not.
- **Duplicate-request records are never cleaned up.** The purge job is designed, not built, and each dealer group's `retention_days` is stored but not read yet.
- **The day board does not show bay outages or technician absences.** The server still refuses bookings that hit them.
- **The US VIN check-digit rule is API-only.** The web form has no identifier country field, so the rule applies only to requests that send `country: "US"` directly to the API.
- **The "incoming request" log line has no `staffId`.** Fastify writes it before the staff check runs; the "request completed" line has it.
- **The race script counts only its own requests.** Two copies running at once each report their own share.
- **httpyac reports success when its opening script fails** (for example on Node 24, where `Temporal` is missing). Read its "14 requests processed (14 succeeded)" line rather than the exit code.
- **Web app leftovers:**
  - A start that was cancelled and rebooked makes that board lane double width for the whole day, so the board scrolls sideways inside its panel.
  - Board rows have uneven heights.
  - Focus returns to the page body after the inspector's "New requests" button.
  - One console 404 appears per page load.

## Built and designed

| Built                                                                                                                                                               | Designed, not built                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Booking with the dealership lock and exclusion constraints; duplicate-request key; free starts and alternatives; cancel; RFC 9457 errors; request ID; Server-Timing | Reschedule; arrived / completed / no-show                                                                          |
| Shifts, absences, bay outages and closures as seeded data, used by availability and booking                                                                         | Endpoint to block time                                                                                             |
| Booking screens, day board, debug pane (inspector, race button)                                                                                                     | Trace-viewer link per request; "explain the pick"                                                                  |
| Health and readiness, OpenAPI, Prometheus metrics, OpenTelemetry traces                                                                                             | —                                                                                                                  |
| Dev stand-in staff identity; the staff channel                                                                                                                      | Staff login; the customer website and partner channels, with an API key per calling system; per-caller rate limits |
| Audit trail, separate contact table, log redaction, time rules                                                                                                      | Vehicle merge; data export and erasure; printouts and CSV                                                          |

## AI collaboration narrative

To be written.
