# Booking scheduler

This is a booking API for dealership workshops, with a small staff web app on top. Staff ask for a service for a car, at a dealership and a time. The system finds a free bay and a qualified technician for the whole job and saves the appointment, or refuses with a reason.

The backend is the layer built in full. Everything it does can be tried without the web app, through a runnable `.http` walkthrough, a race script or `curl`. The OpenAPI UI documents every `/api` route. How it works and why is in the [system design document](docs/system-design.md).

## What is in the repo

| Path                    | Contents                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `apps/api`              | Fastify 5 API on Node 26, Kysely and Postgres 18; migrations, seed data, booking core, telemetry |
| `apps/web`              | Small one-page staff app: booking form, day board, debug pane                                    |
| `packages/contract`     | Zod schemas and error codes shared by the API and the web app                                    |
| `compose.yaml`          | Postgres, a one-shot migrate and seed, the API (serving the web app), Jaeger, Prometheus         |
| `docs/system-design.md` | The system design document                                                                       |
| `docs/walkthrough.http` | A runnable tour of the API                                                                       |
| `docs/openapi.json`     | The generated OpenAPI document; `pnpm verify` fails if it drifts from the code                   |

## Prerequisites

- Node 26 (`.nvmrc`) and pnpm 12.29.0 (`npm i -g pnpm@12.29.0`; Node 26 ships no corepack). Install that version first: an older pnpm may fail when it tries to switch itself.
- Docker with Compose. The test suite starts Postgres through Testcontainers, so it needs Docker too.
- If your Docker socket is a proxy that cannot bind-mount local paths or that drops connections under load (for example a socat bridge to Docker Desktop on WSL), point the tools at the engine's socket directly. If a first start already failed, for example with `error mounting ... not a directory`, run `docker compose down` before starting again:

  ```sh
  export DOCKER_HOST=unix:///var/run/docker.sock
  ```

## Run it

```sh
docker compose up --build
```

Compose builds one image, runs migrations and seed data, then starts the API. Everything it starts listens on 127.0.0.1 only.

| URL                                    | Page                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| http://127.0.0.1:3000/docs             | OpenAPI UI (JSON at `/docs/json`)                                                       |
| http://127.0.0.1:3000/health, `/ready` | Liveness; readiness (database reachable and migrations current)                         |
| http://127.0.0.1:16686                 | Jaeger. A request's trace is at `/trace/<x-request-id>`: the request ID is the trace ID |
| http://127.0.0.1:9090                  | Prometheus, scraping the API's metrics on its internal port 9464                        |
| http://127.0.0.1:3000                  | The staff web app (optional, described below)                                           |

The seed data has two dealer groups and three dealerships (two in `Europe/London`, one in `Asia/Ho_Chi_Minh`), with bays, technicians, shifts, a technician absence, a bay outage and a closure day. Staff members: Riley (two London dealerships), Sam (one), Linh (Ho Chi Minh). Only one technician and one bay can do a wheel alignment at Riverside, so an alignment slot has capacity 1.

To run migrations and seed again on their own, use `docker compose run --rm migrate`; it needs the image that `docker compose up --build` creates. To start again with fresh data, run `docker compose down -v` and then `docker compose up --build`.

### Who is asking: the stand-in staff header

Staff login is not built yet. In its place every `/api` request carries `x-dev-staff-id: <seeded staff UUID>`; the web app's staff picker sends it. The seeded IDs are Riley `80000000-0000-4000-8000-000000000001`, Sam `…0002`, Linh `…0003`:

```sh
curl -H 'x-dev-staff-id: 80000000-0000-4000-8000-000000000001' http://127.0.0.1:3000/api/dealerships
```

Without the header, or with an unknown ID, every `/api` request answers 401. The API accepts the header only when `DEV_STAND_IN_AUTH=true`, and refuses to start with that set unless `NODE_ENV` is `development` or `test` (unset counts as `development`). Audit entries and logs take "who" from it, so adding a login later changes only where that comes from.

### Database users

- `app` (`DATABASE_URL`): what the API uses. It can select, insert and update. It cannot delete, truncate or change the schema, change an audit entry, or write to the tables that track migrations.
- `owner` (`MIGRATION_DATABASE_URL`): migrations, seed and reset only. The API never receives it.

## Try the backend

The OpenAPI UI and `curl` need only the running compose stack. The walkthrough and the race script also need the packages installed, and the race script needs the shared contract built. Once is enough:

```sh
pnpm install
pnpm build:contract
```

Every booking request needs a key of its own in the `Idempotency-Key` header, called the request key here. Sending the same key again returns the first answer and never makes a second booking. A refusal also stays with its key, so use a new key to try again.

### Explore the API

Open http://127.0.0.1:3000/docs to read the `/api` routes with their request, response and error shapes; the same document is in `docs/openapi.json`. To send requests from that page, choose "Authorize", enter a staff ID from above, and use "Try it out".

### Make a booking

If 13 January 2027 has passed, change `localStart` to a weekday in the next 60 days first.

```sh
curl -i http://127.0.0.1:3000/api/appointments \
  -H 'x-dev-staff-id: 80000000-0000-4000-8000-000000000001' \
  -H 'Idempotency-Key: my-first-booking' \
  -H 'content-type: application/json' \
  -d '{
    "dealershipId": "20000000-0000-4000-8000-000000000001",
    "serviceTypeId": "50000000-0000-4000-8000-000000000001",
    "localStart": "2027-01-13T10:00",
    "vehicle": { "identifiers": [{ "type": "plate", "value": "AB12 CDE" }] },
    "contact": { "name": "Ann", "email": "ann@example.test" }
  }'
```

Send it again and the same booking comes back, with `idempotency-replayed: true`. If you change the date, change the key too.

### Walk through the API

```sh
apps/api/node_modules/.bin/httpyac send docs/walkthrough.http --all
```

Run it with Node 26 on `PATH`: the date-picking script uses `Temporal`.

Fourteen requests in order: health, reference data, availability, a booking, the same request again, the same key with a different body, a refusal with alternatives, the same car at another dealership, a time skipped by a clock change, a Sunday (closed), a cancel and its repeat, and availability again.

### Race twenty bookings at one slot

With `docker compose up` running (the API on :3000, the database published on 127.0.0.1:55432), and Node 26 on `PATH`:

```sh
pnpm --filter @app/api race -- --n 20 --base http://127.0.0.1:3000 --staff 80000000-0000-4000-8000-000000000001 --service alignment
```

It reads the free starts for the next weekday that has one, sends 20 bookings for the first of them at once, prints whether each was created, refused or busy with its request ID, and then checks the database for overlaps. It exits non-zero if the number created differs from the capacity or if any overlap is found, so use at least as many requests as the capacity it prints. "Refused" means the slot is taken; "busy" means the request ran out of time, and nothing was booked. The booking it makes stays in the database. `DATABASE_URL` overrides the database it checks.

### Follow one request into its trace

Every response carries `x-request-id`, and the request ID is the trace ID:

```sh
curl -si -H 'x-dev-staff-id: 80000000-0000-4000-8000-000000000001' http://127.0.0.1:3000/api/dealerships | grep -i x-request-id
```

Open `http://127.0.0.1:16686/trace/<x-request-id>` in Jaeger, with the value from that header, to see the steps of the request: the HTTP call, each database query, and for a booking also the transaction, each lock, and each bay and technician pair it tried. Responses also carry `Server-Timing: db;dur=…, lock;dur=…`, and Prometheus at http://127.0.0.1:9090 has the booking counters and lock-wait histograms.

## The web app and debug pane

A minimal frontend is included for the sake of demonstration: http://127.0.0.1:3000 serves a one-page staff app. Pick who you are acting as, book one of the free start times, see why a booking was refused, and cancel from the day board with a reason, by bay or by technician. With "Suggest other times" ticked, a refusal also lists free times, and choosing one books it straight away. Dates and times are entered as `YYYY-MM-DD` and 24-hour `HH:mm` in the dealership's time.

The debug pane beside it has a request inspector, with each call's request ID, timing and error body, and a race button that sends several bookings for one start time at once and counts what was created, refused or busy. The total time is measured in the browser, and the database and lock times come from the `Server-Timing` header; the full trace of a request is in Jaeger under its request ID.

## Develop locally

Stop the full compose stack first (`docker compose down`); the dev API also uses port 3000. Like compose, `pnpm dev` listens on this machine only.

```sh
pnpm install
pnpm build:contract              # the API scripts import the built contract
docker compose up -d --wait db   # Postgres on 127.0.0.1:55432
pnpm --filter @app/api db:migrate
pnpm --filter @app/api db:seed
pnpm dev                         # contract watch, API on :3000 (tsx), web on Vite with /api proxied
```

Open the web app at http://localhost:5173, where Vite serves it. In dev the API on :3000 serves only `/api`, `/docs`, `/health` and `/ready`.

`.env.example` lists the main settings with example values; the API's other settings, with their defaults, are in `apps/api/src/config.ts`. Compose also sets `OTEL_EXPORTER_OTLP_ENDPOINT`, the address for traces. Nothing reads a `.env` file: the package scripts and compose set the values. `ALLOW_DB_RESET=true pnpm --filter @app/api db:reset` empties every table except the migration history, staff included, so run `db:seed` afterwards. `db:reset` refuses without the flag, and always under `NODE_ENV=production`. `SERVER_TIMING=true`, already set by compose and `pnpm dev`, turns on the `Server-Timing` header.

## Tests

```sh
pnpm install
pnpm verify
```

Stop `pnpm dev` first if it is running. The tests start their own database, so the compose stack is not needed.

This runs the type check, lint, all tests, the format check, and two checks that generated files still match the code: the OpenAPI document (`pnpm --filter @app/api openapi:write` regenerates it) and the database types in `apps/api/src/db/generated.ts`, which are generated from the migrations on a throwaway Postgres (`pnpm --filter @app/api db:types` regenerates them after a migration change; it needs Docker and a built contract). CI runs the same command on every pull request, and also builds the image and checks the compose stack with `scripts/compose-smoke.sh`.

| Suite                                  | Coverage                                                                                                                                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contract`                    | Request shapes: local dates and times, VIN format and the US check digit, contact rules                                                                                                                           |
| `apps/api` unit                        | Time rules (DST gaps and overlaps, windows, grid, hours), day model and free starts, normalising of emails, phone numbers and vehicle identifiers, lock keys, deadlines                                           |
| `apps/api` integration (real Postgres) | Exclusion constraints and composite keys, database privileges, customer and car matching, booking, refusals and alternatives, repeated requests, cancel, day board, no personal data in logs or traces            |
| `apps/api` concurrency                 | Twenty bookings at once for one slot create exactly one; capacity is filled and never exceeded; booking against cancel and against blocked time in both orders; one key used in parallel books once; no deadlocks |
| `apps/web`                             | Request key handling (no double booking on double submit, timeout or retry), dealership-local time regardless of browser zone, inspector and race button                                                          |

About the concurrency tests:

- They run with 30 s limits, so a slow machine cannot turn a refusal into a busy answer. They were also run ten times under the real 5 s and 2 s limits: 130 of 130 passed, and the slowest booking took 1.13 s against the 2 s lock wait.
- The race against blocked time uses a writer that exists only in the tests, because the endpoint for blocking time is not built.
- The dealership lock is the main guard against double booking, and the database's exclusion constraints are behind it. [Section 15 of the design document](docs/system-design.md#15-testing-strategy-and-ci) shows what fails when each one is removed.

The API tests run under `TZ=Pacific/Kiritimati` so that no test passes only because of the machine's own time zone. `API_TEST_MAX_WORKERS` (default 4) limits parallel test files.

## Known limits

Bookings and data:

- A customer is matched by email, then by phone, and the oldest record wins. A phone number that has changed hands can attach a booking to its previous owner's record. The booking itself keeps the name and contact details as typed.
- A car booked without a VIN gets a new record each time, so it has no history and is not checked for being booked twice.
- Saved request keys are never cleaned up. The purge job is designed, not built, and each dealer group's `retention_days` and `region` are stored but not read yet.
- A cancel that hits a database deadlock answers 500 and is not retried. Only a writer outside the API can cause one.
- The US check digit in a VIN is checked only for requests that send `country: "US"` to the API. The web form has no field for it.

Running and measuring:

- Speed was measured on one laptop, with ten clients for two minutes: 95% of requests finished within 31 ms at about 10 requests a second, and within 99 ms at 244. `pnpm --filter @app/api load -- --bases <address>` repeats the second run; it makes thousands of bookings at that address.
- One request can take about 10 s at worst: up to 5 s for the staff check and 5 s for the work after it. Then it answers "busy".
- Two API instances and PgBouncer 1.26 were tested; older PgBouncer versions and a database failover were not.
- The "incoming request" log line has no `staffId`, because Fastify writes it before the staff check. The "request completed" line has it.
- The walkthrough tool (httpyac) reports success even when its opening script fails, for example on Node 24. Read its "14 requests processed (14 succeeded)" line.
- Two copies of the race script running at once each count only their own requests.

Web app:

- The day board does not show closures, bay outages or technician absences. The server still refuses bookings that hit them.
- It was checked in Chromium and Firefox. Safari and screen readers were not tested. A booking answer that arrives while the cancel dialog is open is shown and not announced to a screen reader.

## Built vs designed

A summary. The full list is in [section 17 of the design document](docs/system-design.md#17-built-vs-designed), and the assumptions behind it are in [section 19](docs/system-design.md#19-assumptions-and-open-questions).

| Built                                                                                                                                                             | Designed, not built                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Booking with the dealership lock and exclusion constraints; request key; free start times and suggested times; cancel; RFC 9457 errors; request ID; Server-Timing | Reschedule; arrived, completed, no-show                                                                            |
| Shifts, absences, bay outages and closures as seeded data, used by availability and booking                                                                       | Endpoint to block time                                                                                             |
| Booking screens, day board, debug pane (inspector, race button)                                                                                                   | A trace link per request; showing why a bay and technician were picked                                             |
| Health and readiness, OpenAPI, Prometheus metrics, OpenTelemetry traces                                                                                           | Dashboards and alert rules                                                                                         |
| Stand-in staff header; bookings made by staff                                                                                                                     | Staff login; the customer website and partner channels, with an API key per calling system; per-caller rate limits |
| Audit trail, separate contact table, log redaction, time rules                                                                                                    | Vehicle and customer merge; data export and erasure; printouts and CSV                                             |

## AI collaboration narrative

I used Claude Code for this project. The AI did the research, wrote the code and ran most of the reviews. I made the main product, scope and design decisions, often by accepting or changing a recommendation, and approved the plan before the build started. The AI made the smaller decisions during the build. This section was drafted with Claude from the project logs and changed at my direction. The design phase is covered in [section 18 of the design document](docs/system-design.md#18-how-genai-was-used-in-the-design-phase).

### Process

The work followed a spec-first flow.

1. Requirements: read the brief, research how garages take bookings, list the requirements.
2. Design: go through it part by part. The options, edge cases and scope go into the design document and notes, and each decision into a log.
3. Scope: sort everything into build, design only, or leave out.
4. Plan: split the build into 19 tasks across 5 pull requests, with the tests for each task named up front.
5. Build: one agent per coding task. Each group of tasks is reviewed before the next group starts.

### Some of the things I asked

- Where did this reason come from, and was it checked?
- Does the locking hold for everything else that writes data?
- Are we over-engineering this?
- Has anyone reviewed the plan?
- Is there anything the reviews left out?
- Why are the database types written by hand?

### How the agents were set up

- Decisions go in a log with who made them and, in most cases, the reason or evidence.
- Agents are told to say whether a claim was run, read or assumed. It did not always happen, and the misses were logged.
- Reviewers and checkers get acceptance criteria and reach their own verdict.
- Work is reviewed by a different agent from the one that wrote it.
- Review loops stop after three rounds, and whatever is left is written down.
- End-to-end checks need a measurement for each step, and a screenshot alone does not count.

### Verification

- The tests run against a real Postgres, including races where 20 bookings go for one slot.
- The locks and the database rules were taken out one at a time to see which tests fail.
- The first design retried deadlocks. Measuring showed it lost bookings, so it was replaced by a lock.
- A separate agent followed the README from a fresh clone.
- End-to-end runs covered booking, refusals, cancelling, time zones and dropped connections.
- CI runs the type check, lint, tests, and checks that the API document and database types match the code.

### Limits

- Most reviews were done by Claude models, which may all miss the same things. Gemini models also reviewed the design, and read the code once near the end. The last fixes after that were reviewed by Claude only.
- The AI made the smaller build decisions, and I read them in a summary.
- Performance was measured on one laptop.
- Other features were considered. Some are designed and not built, and are listed under [Built vs designed](#built-vs-designed). Gaps in what is built are under [Known limits](#known-limits).
