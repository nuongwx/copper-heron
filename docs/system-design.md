# Booking scheduler: system design

This is a booking API for dealership workshops, with a small staff web app on top. Staff ask for a service for a car, at a dealership and a time. The system finds a free bay and a qualified technician for the whole job and saves the appointment, or refuses with a reason.

Booking, listing free times, cancelling and the day board are built. Login, rescheduling and online booking are designed only.

## Reading guide

| Content                                                | Section                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Architecture diagram                                   | [1. Context and scope](#1-context-and-scope), then [6. Architecture](#6-architecture) for the inside of the API |
| Role of each component                                 | [7. Component roles](#7-component-roles)                                                                        |
| Data flow                                              | [9. Data model and data flow](#9-data-model-and-data-flow)                                                      |
| Technologies and why                                   | [11. Technology choices](#11-technology-choices)                                                                |
| Observability                                          | [13. Observability](#13-observability)                                                                          |
| GenAI in the design phase                              | [18. How GenAI was used in the design phase](#18-how-genai-was-used-in-the-design-phase)                        |
| Scalability, performance, reliability, maintainability | [3. Requirements](#3-requirements)                                                                              |
| Assumptions                                            | [19. Assumptions and open questions](#19-assumptions-and-open-questions)                                        |

<details>
<summary>All sections</summary>

- [1. Context and scope](#1-context-and-scope)
- [2. Goals and non-goals](#2-goals-and-non-goals)
- [3. Requirements](#3-requirements)
- [4. Domain model](#4-domain-model)
- [5. Where each rule is enforced](#5-where-each-rule-is-enforced)
- [6. Architecture](#6-architecture)
- [7. Component roles](#7-component-roles)
- [8. API](#8-api)
- [9. Data model and data flow](#9-data-model-and-data-flow)
- [10. Deep dives](#10-deep-dives)
- [11. Technology choices](#11-technology-choices)
- [12. Alternatives considered and abandoned](#12-alternatives-considered-and-abandoned)
- [13. Observability](#13-observability)
- [14. Security and compliance notes](#14-security-and-compliance-notes)
- [15. Testing strategy and CI](#15-testing-strategy-and-ci)
- [16. Scale, failure modes and deployment](#16-scale-failure-modes-and-deployment)
- [17. Built vs designed](#17-built-vs-designed)
- [18. How GenAI was used in the design phase](#18-how-genai-was-used-in-the-design-phase)
- [19. Assumptions and open questions](#19-assumptions-and-open-questions)
- [Appendix A. Vehicle identity](#appendix-a-vehicle-identity)
- [Appendix B. Personal data](#appendix-b-personal-data)
- [Appendix C. Sources](#appendix-c-sources)

</details>

## 1. Context and scope

Clients reach the API through a runnable `.http` walkthrough, a race script, `curl`, the OpenAPI UI or the web app.

```mermaid
flowchart LR
    advisor["Service advisor<br/>(person)"]
    tools["HTTP clients<br/>curl, .http walkthrough, race script"]
    web["Staff web app (thin)<br/>React + Vite, served by the API"]
    custsite["Customer self-service site<br/>(designed, not built)"]
    partner["Partner system<br/>(designed, not built)"]
    api["Scheduler API<br/>Node.js 26 + Fastify"]
    db[("Postgres 18<br/>bookings, resources, people")]
    jaeger["Jaeger<br/>traces"]
    prom["Prometheus<br/>metrics"]
    advisor -->|"browser"| web
    advisor -->|"terminal"| tools
    web -->|"JSON over HTTP, stand-in staff header"| api
    tools -->|"JSON over HTTP, stand-in staff header"| api
    custsite -.->|"JSON over HTTPS, own API key"| api
    partner -.->|"JSON over HTTPS, own API key"| api
    api -->|"SQL, one transaction per booking"| db
    api -->|"OTLP traces"| jaeger
    tools -->|"SQL, race script only: overlap check"| db
    prom -->|"scrape, internal port 9464"| api
```

Dotted arrows are designed, not built. Logs go to standard output as JSON lines.

| Actor                      | Actions                                                | Access                                                                                                             |
| -------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Service advisor (staff)    | books, cancels, reads the day board                    | the API from any HTTP client, or the staff web app; identity comes from a stand-in staff header until login exists |
| Customer self-service site | lets a customer book online                            | designed: the same API with its own key                                                                            |
| Partner system             | a fleet or OEM app books for a customer                | designed: the same API with its own key                                                                            |
| Workshop                   | bays, technicians, shifts, absences, outages, closures | seed data; no admin screens or block-time endpoint                                                                 |

The brief asks for: a booking request for a vehicle, service type and dealership at a desired time; a real-time check that a service bay and a qualified technician are both free for the entire duration; a persistent appointment record linking customer, vehicle, technician and bay. All three are built.

Data boundary: a **dealer group** (the legal entity that owns the customer relationship) contains one or more **dealerships** (locations). Customer, vehicle and staff records belong to one group and never cross it; composite foreign keys enforce this. Service types, bay types and skills are shared by all groups, so a job takes the same time everywhere.

## 2. Goals and non-goals

### Goals

1. A booking gets one bay and one technician for the whole job, or a refusal with a reason.
2. A bay, a technician or an individually identified car is never booked twice at the same time.
3. Every channel goes through the same booking core.
4. Times are correct in each dealership's own time zone.
5. Personal data stays out of logs and traces.

### Non-goals (left out on purpose)

| Non-goal                                               | Reason                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------- |
| Admin screens for bays, technicians, hours             | seed data proves the rules; screens add UI without new logic               |
| Labour-hour budgets, courtesy-car and waiter counters  | capacity rules beyond bay and technician; can be added later               |
| Holds that expire before confirmation                  | bookings confirm instantly; the design keeps room for a `requested` status |
| Payments, parts, job cards, notifications              | outside the booking problem                                                |
| Confirming a car's identity against outside registries | the booking records the car as the customer gives it, after a format check |

## 3. Requirements

### Functional

**Built**

- Request an appointment for a vehicle, service type and dealership at a local time.
- Check that a suitable bay and a qualified technician on shift are both free for the whole job.
- Save an appointment linking the customer, vehicle, technician and bay.
- Refuse with a reason, and suggest the nearest free times when asked.
- List the free start times for a day.
- Cancel an appointment.
- Show a day board for each dealership.
- Repeat a request safely: the same key gets the same answer and never a second booking.
- Refuse a car, identified by its VIN, that already has a booking at that time at any dealership in the group.
- Record a car by VIN, chassis number, plate or another number. Only a valid VIN joins an existing record.
- Show staff only the dealerships they work at.
- Keep an audit trail of who booked, cancelled or created a record.

**Designed, not built**

- Reschedule; mark a job as arrived, completed or no-show.
- Staff login; booking by customers and partner systems.
- Block out time for a bay, a technician or a whole dealership.
- Find and merge duplicate vehicle records.
- Export and erase a customer's personal data.
- Print the day and a confirmation; export bookings as CSV.

### Non-functional

The brief gives no figures, so these targets are assumptions.

| Quality         | Target                                                                                                                                                                                                  | Approach                                                                                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correctness     | no overlapping live bookings for a bay, a technician or an identified car                                                                                                                               | one lock per dealership, with exclusion constraints in the database behind it                                                                                                                                         |
| Performance     | 95% of bookings under 500 ms at normal load                                                                                                                                                             | short transactions and bounded lock waits; measured at 35 ms with about 10 requests a second on one laptop ([section 15](#15-testing-strategy-and-ci))                                                                |
| Scalability     | bookings at different dealerships do not wait for each other, unless they are for the same customer or car. They share one connection pool per process, which a long queue at one dealership could fill | the lock covers one dealership; everything a booking writes belongs to one dealer group, which is also the unit to split the data by ([section 16](#16-scale-failure-modes-and-deployment))                           |
| Reliability     | the booking and cancel transactions finish or give up within 5 s, and a repeated request never books twice                                                                                              | a deadline inside those transactions (the staff check before them has its own 5 s), a request key (the `Idempotency-Key` header), and one transaction per booking                                                     |
| Maintainability | a rule is changed in one place, and a mismatch is caught automatically                                                                                                                                  | one shared contract for API, web app and API documentation; time rules as pure functions; database types generated from the migrations; CI fails when the API document or the database types no longer match the code |
| Observability   | any request can be followed from its id                                                                                                                                                                 | logs, traces and error answers share one id; metrics show the totals ([section 13](#13-observability))                                                                                                                |
| Privacy         | no personal data in logs or traces                                                                                                                                                                      | request bodies are never logged; tests search the logs and traces for real values                                                                                                                                     |
| Availability    | a standby can take over                                                                                                                                                                                 | designed, not built ([section 16](#16-scale-failure-modes-and-deployment))                                                                                                                                            |

A live booking is one that is `confirmed`, `arrived` or `completed`: it holds its bay, technician and vehicle. An exclusion constraint is a database rule that refuses two rows for the same resource with overlapping times.

## 4. Domain model

### Entities

| Entity                           | Description                                                                                                                                                                                           |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dealer group                     | legal entity; owns customers, vehicles, staff; `region` and `retention_days` columns, stored and not yet read                                                                                         |
| Dealership                       | IANA time zone, country, opening hours per weekday, slot grid (15 min), horizon (60 days), offered service types                                                                                      |
| Bay, bay type                    | a bay with an `active` flag (retired, never deleted); a service needs one bay type                                                                                                                    |
| Technician, qualification, shift | `active` flag; skills dated by day (`valid_from`, `valid_to`); one shift per weekday                                                                                                                  |
| Blocked time                     | technician absence, bay outage or dealership closure over a UTC range                                                                                                                                 |
| Service type                     | duration, bay type, skill                                                                                                                                                                             |
| Staff member                     | belongs to one dealer group; linked to the dealerships they work at                                                                                                                                   |
| Customer, vehicle                | internal ids inside a dealer group; contact details and identifiers in their own tables                                                                                                               |
| Vehicle identifier               | type (`vin`, `chassis`, `plate`, `authority_issued`, `other`), optional country, raw value as typed, normalised value                                                                                 |
| Appointment                      | dealership, service, vehicle, bay, technician, local start, zone and UTC range, status, channel, creating staff member; contact link; copies of contact and identifiers as given; cancellation record |
| Audit entry                      | staff member, action, record, time, channel, request ID, what changed, customer ids concerned                                                                                                         |

### Appointment lifecycle

```mermaid
flowchart LR
    start((start)) -->|booked| confirmed
    confirmed -->|cancelled by staff| cancelled
    start -.->|held| requested
    requested -.->|accepted| confirmed
    confirmed -.->|car arrives| arrived
    arrived -.->|work done| completed
    confirmed -.->|customer absent| no_show[no-show]
    classDef built stroke-width:2px
    classDef designed stroke-dasharray:5 5
    class start,confirmed,cancelled built
    class requested,arrived,completed,no_show designed
```

Solid lines are built. Dotted lines are designed, not built.

A booking is confirmed at once, and cancelling frees its bay and technician. The brief stops at a confirmed appointment, so the workshop steps after it are left for later. Rescheduling is also designed only, as a cancel and a new booking in one transaction. The schema already accepts `arrived` and `completed`, and both hold their bay and technician, so adding them needs no change to the exclusion constraints. `requested` and `no_show` are not accepted yet and need a migration. A booking can become arrived only from confirmed, completed only from arrived, and no-show only after the start.

## 5. Where each rule is enforced

| Rule                                                                                                                                        | Enforcement                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start inside the booking window; whole job inside one local day's hours; no closure overlap                                                 | time rules (pure, clock injected). Staff can book from the current minute, at any minute; a minimum lead and the time grid are coded for the designed online channel (2 h is the planned lead) and cannot be reached yet |
| Local time exists and is unambiguous when clocks change (daylight saving time, DST)                                                         | time rules                                                                                                                                                                                                               |
| Technician qualified on the local date and on shift for the whole job; bay active and of the type; neither absent nor in outage             | day query and day model                                                                                                                                                                                                  |
| No overlapping live booking per bay, technician, vehicle                                                                                    | dealership lock, then exclusion constraints as the backstop                                                                                                                                                              |
| Lock order: request key, identity locks (email, phone and car numbers, sorted), vehicle row, dealership lock, then a second read of the day | booking service                                                                                                                                                                                                          |
| Records belong to the same dealership or dealer group                                                                                       | composite foreign keys such as `(dealership_id, bay_id)`, `(dealer_group_id, created_by_staff_id)`                                                                                                                       |
| Staff see and act only at their dealerships                                                                                                 | the stand-in staff header, then a dealership check on every route (inside the update for cancel); else 404                                                                                                               |
| A booking never overwrites customer or vehicle records                                                                                      | booking service                                                                                                                                                                                                          |

## 6. Architecture

```mermaid
flowchart TB
    subgraph web["apps/web: React + Vite + TanStack Query, one page"]
        pages["Staff picker · Booking form · Day board · Debug pane"]
    end
    subgraph contract["packages/contract: Zod schemas"]
        schemas["request and response schemas, error codes"]
    end
    subgraph api["apps/api: Node.js + Fastify"]
        edge["Edge: request ID = trace ID · stand-in staff identity ·<br/>Zod validation · RFC 9457 errors · OpenAPI · Server-Timing"]
        core["Booking core: time rules (pure) · day model and candidate order ·<br/>booking service (transaction, locks, savepoints, request key) · alternatives · cancel"]
        people["Customers and vehicles: normalise · match or create"]
        privacy["Privacy: log and span redaction"]
        data["Data access: Kysely"]
        edge --> core
        edge --> privacy
        edge --> data
        core --> people
        core --> data
        people --> data
    end
    pg[("Postgres 18")]
    pages -->|"fetch JSON"| edge
    pages -.->|"imports schemas"| schemas
    edge -.->|"imports schemas"| schemas
    data -->|"SQL"| pg
```

Solid arrows are runtime calls; dotted arrows are build-time imports. The privacy box is logger and telemetry settings, and has no module of its own.

## 7. Component roles

| Component                | Responsibility                                                                                                                                                                                                  | Boundary                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Staff web app            | pick the acting staff member, book with free-start quick picks, show refusals with alternatives, cancel from the day board; debug pane with request inspector and race button                                   | decides nothing; it repeats a few server rules for display                                                                         |
| packages/contract        | Zod schemas for the `/api` request bodies, queries and responses, and the error codes, shared by API and web                                                                                                    | validation only (formats, dates, the VIN check digit); no booking rules                                                            |
| Edge                     | request ID, staff member from the stand-in staff header, validation, RFC 9457 errors, OpenAPI, Server-Timing                                                                                                    | no booking rules; only simple reads (staff, dealership and service lists, readiness)                                               |
| Time rules and day model | pure functions: window, grid, hours, closures, DST, free starts, candidate order, alternatives ranking                                                                                                          | no access to the database or the clock                                                                                             |
| Booking service          | the transaction: claim the key, lock in order, re-read the day, try free bay and technician pairs (candidates), each behind an undo point (savepoint), write appointment, copies, audit entry and stored answer | calls nothing outside Postgres inside the transaction                                                                              |
| Customers and vehicles   | normalise email, phone and identifiers; match or create under identity locks                                                                                                                                    | never overwrites stored records                                                                                                    |
| Privacy                  | keep request bodies and client addresses out of logs, clear span status messages                                                                                                                                | never logs a personal value                                                                                                        |
| Data access              | Kysely queries, migrations, seed                                                                                                                                                                                | the day query filters by active flag, bay type, skill dates and weekday, and the constraints are in the migrations; no other rules |
| Postgres                 | durable state, and the constraints behind the lock                                                                                                                                                              |                                                                                                                                    |

## 8. API

Bodies are JSON; errors on `/api` routes are `application/problem+json` (RFC 9457) with a stable `code` and the request ID, and requests that fail the schema also get `errors`, a list of `{path, message}`. The generated document is in [openapi.json](openapi.json); it declares the stand-in staff header, so the OpenAPI UI can send requests. Every `/api` route needs the `x-dev-staff-id` header ([section 10.6](#106-permissions)).

| Method | Path                                                      | Purpose                                                        |
| ------ | --------------------------------------------------------- | -------------------------------------------------------------- |
| GET    | `/api/dealerships`, `/api/dealerships/{id}/service-types` | the staff member's dealerships; services offered at one        |
| GET    | `/api/dealerships/{id}/availability?serviceTypeId&date`   | free local starts for a day, each with its capacity            |
| POST   | `/api/appointments` (header `Idempotency-Key`, required)  | book; optional `alternatives: {count, withinDays}`             |
| GET    | `/api/appointments?dealershipId&date`                     | day board: bays, technicians, that local day's appointments    |
| GET    | `/api/appointments/{id}`                                  | detail                                                         |
| POST   | `/api/appointments/{id}/cancel`                           | cancel with a reason                                           |
| GET    | `/health`, `/ready`, `/docs`                              | liveness, readiness, OpenAPI UI; metrics on internal port 9464 |

Booking request:

```json
{
  "dealershipId": "…",
  "serviceTypeId": "…",
  "localStart": "2027-01-14T09:30",
  "vehicle": {
    "identifiers": [
      { "type": "vin", "value": "…", "country": "US" },
      { "type": "plate", "value": "…" }
    ]
  },
  "contact": { "name": "…", "email": "…", "phone": "…" },
  "alternatives": { "count": 3, "withinDays": 7 }
}
```

Objects are strict at every depth (unknown key: 400). One to five identifiers; a contact needs an email or a phone; `count` 1 to 10, `withinDays` 0 to 14.

| Status   | Code                                                                    | Condition                                                                                                |
| -------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 200      |                                                                         | reads, and a cancel: the cancelled appointment, also when it is repeated                                 |
| 201      |                                                                         | booked: bay, technician, local start and end, zone, UTC range, status, contact; `Location`               |
| 400      | `VALIDATION_FAILED`                                                     | bad body or query, missing key header, malformed id, invalid VIN or phone                                |
| 401      | `AUTH_REQUIRED`                                                         | no valid stand-in staff header                                                                           |
| 404      | `NOT_FOUND`                                                             | dealership or appointment not visible to the staff member; service not offered                           |
| 409      | `SLOT_UNAVAILABLE`                                                      | reason `no_bay`, `no_technician`, `vehicle_busy` or `taken`; optional `alternatives`                     |
| 409      | `VEHICLE_AMBIGUOUS`                                                     | the VINs given match more than one vehicle record                                                        |
| 409      | `STATE_CHANGED`                                                         | cancel of an appointment neither `confirmed` nor `cancelled`                                             |
| 413, 415 | `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`                           | body over 16 KiB; a content type the server does not read, such as XML (`text/plain` gives 400)          |
| 422      | `IDEMPOTENCY_KEY_REUSED`                                                | same key, different body                                                                                 |
| 422      | `OUTSIDE_HOURS`, `OUTSIDE_WINDOW`, `DST_GAP`, `DST_OVERLAP`, `OFF_GRID` | time rules; `OUTSIDE_HOURS` says closed day, closure, or opening hours                                   |
| 500      | `INTERNAL`                                                              | unexpected error; no database detail leaves the server                                                   |
| 503      | `RESOURCE_BUSY`                                                         | lock wait, time limit or connection wait reached, or a second deadlock; `Retry-After` 1 or 2 s at random |

`/ready` answers 503 with `{status, reason}` in plain JSON.

A refusal looks like this:

```json
{
  "type": "/problems/slot-unavailable",
  "title": "Slot unavailable",
  "status": 409,
  "detail": "No suitable bay is free at this time.",
  "code": "SLOT_UNAVAILABLE",
  "requestId": "7cbead747998d9cfc87ba7f769317c84",
  "reason": "no_bay",
  "alternatives": [{ "localStart": "2026-12-29T13:00", "capacity": 1 }]
}
```

A repeated request's answer carries `idempotency-replayed: true`, whether it was a booking or a refusal. The exception is a staff member who can no longer see the dealership: they get a new 404 without the header.

Three entries are in the contract and tested, yet no request through the built API produces them: `OFF_GRID` (online channel only; unit-tested), `STATE_CHANGED` (needs an `arrived` or `completed` booking, which no route creates; tested by writing the status directly) and the reason `taken` (needs a write that bypasses the dealership lock; tested by holding an uncommitted insert).

## 9. Data model and data flow

### Data model (relevant tables only)

```mermaid
erDiagram
    DEALER_GROUP ||--o{ DEALERSHIP : has
    DEALER_GROUP ||--o{ CUSTOMER : owns
    DEALER_GROUP ||--o{ VEHICLE : owns
    DEALER_GROUP ||--o{ STAFF_MEMBER : employs
    STAFF_MEMBER ||--o{ STAFF_DEALERSHIP : "works at"
    DEALERSHIP ||--o{ STAFF_DEALERSHIP : staffed
    DEALERSHIP ||--o{ OPENING_HOURS : has
    DEALERSHIP ||--o{ DEALERSHIP_SERVICE_TYPE : offers
    DEALERSHIP ||--o{ BAY : has
    DEALERSHIP ||--o{ TECHNICIAN : employs
    DEALERSHIP ||--o{ BLOCKED_TIME : "closures, absences, outages"
    BAY }o--|| BAY_TYPE : is
    TECHNICIAN ||--o{ QUALIFICATION : holds
    TECHNICIAN ||--o{ TECHNICIAN_SHIFT : works
    SERVICE_TYPE }o--|| BAY_TYPE : needs
    SERVICE_TYPE }o--|| SKILL : needs
    QUALIFICATION }o--|| SKILL : for
    CUSTOMER ||--|| CUSTOMER_CONTACT : "personal data"
    VEHICLE ||--o{ VEHICLE_IDENTIFIER : carries
    APPOINTMENT }o--|| DEALERSHIP : at
    APPOINTMENT }o--|| SERVICE_TYPE : for
    APPOINTMENT }o--|| VEHICLE : for
    APPOINTMENT }o--|| BAY : uses
    APPOINTMENT }o--|| TECHNICIAN : uses
    APPOINTMENT }o--|| STAFF_MEMBER : "created by"
    APPOINTMENT ||--|| APPOINTMENT_PARTY : "contact (customer link)"
    APPOINTMENT ||--|| APPOINTMENT_DETAILS_COPY : "contact details as given"
    APPOINTMENT ||--o{ APPOINTMENT_VEHICLE_COPY : "identifiers as given"
    APPOINTMENT ||--o| APPOINTMENT_CANCELLATION : "reason, who, when"
    STAFF_MEMBER ||--o{ IDEMPOTENCY_KEY : "keys per staff member (no foreign key)"
    STAFF_MEMBER ||--o{ AUDIT_ENTRY : "acted"
```

On `appointment`:

- `local_start` + `time_zone` (what was booked) and `starts_at`, `ends_at` as `timestamptz` (derived); `bay_id`, `technician_id`, `vehicle_id`, `created_by_staff_id` all `NOT NULL`; `CHECK (ends_at > starts_at)`.
- Three partial exclusion constraints, one per resource:
  `EXCLUDE USING gist (bay_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (status IN ('confirmed','arrived','completed'))`, the same for `technician_id` and `vehicle_id` (needs `btree_gist`).
- `channel` is always `staff` today. Cancellation reason, staff member and time live in `appointment_cancellation`.

Personal data sits in `customer_contact`, the two appointment copies, `vehicle_identifier`, the cancellation reason (free text), and technician and staff names. `appointment_party` holds only the customer link, so the designed erasure can wipe contact data without rewriting appointment rows. An audit entry points to a booking, customer or vehicle by type and id. It never stores contact details, vehicle identifiers or the cancellation reason: it keeps a fixed list of field names for a new customer, identifier types for a new vehicle, and ids, start time and status for a booking.

### Data flow: booking

A booking is one database transaction:

1. Save the request key, so a repeat of the same request waits and gets the same answer.
2. Check access and the time rules.
3. Take the locks: customer and car, then the dealership.
4. Read the day again under the lock and pick a free bay and technician.
5. Save the appointment, or undo the attempt and save the refusal, then commit.

A savepoint is an undo point inside the transaction. A candidate is one free bay and technician pair.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client (web app, curl, script)
    participant E as Edge
    participant S as Booking service
    participant P as Postgres
    C->>E: POST /api/appointments + Idempotency-Key + stand-in staff header
    E->>E: staff lookup (401), validate body (400)
    E->>S: book(command)
    S->>P: BEGIN READ COMMITTED, set lock_timeout, statement_timeout
    S->>P: INSERT key row ON CONFLICT DO NOTHING (a repeat waits here, then replays)
    S->>P: dealership visible? service offered? load the day
    S->>S: resolve local start (DST) and time rules, any refusal here is stored and committed (an invalid phone gives 400 and stores nothing)
    S->>P: SAVEPOINT attempt
    S->>P: identity advisory locks, sorted (email, phone, each identifier)
    S->>P: match or create customer (email, then phone) and vehicle (VIN only)
    S->>P: known vehicle: lock its row FOR NO KEY UPDATE, already booked then? refuse
    S->>P: dealership advisory lock
    S->>P: re-read the day under the lock, re-check time rules
    loop candidates (least booked that day, random tie-break, at most 24)
        S->>P: SAVEPOINT candidate, INSERT appointment
        alt inserted
            S->>P: RELEASE SAVEPOINT
        else overlap on bay or technician
            S->>P: ROLLBACK TO SAVEPOINT candidate, try the next
        else overlap on vehicle
            S->>P: ROLLBACK TO SAVEPOINT candidate, stop as vehicle_busy
        end
    end
    alt booked
        S->>P: contact link, copies, audit entry, stored answer, COMMIT
    else refused
        S->>P: ROLLBACK TO SAVEPOINT attempt, alternatives if asked, store refusal, COMMIT
    end
    S-->>E: 201, 400, 404, 409, 422, or 503 on lock wait or deadline
    E-->>C: appointment or problem+json
```

A refusal rolls back to the `attempt` savepoint, undoing any customer or vehicle the attempt created; the key row and the stored refusal then commit together.

### Data flow: availability and alternatives

1. Per day, a few queries load for the dealership: opening hours, active bays of the type, technicians qualified that day with a shift that weekday, live bookings and blocked time overlapping the day.
2. In memory, each grid start inside hours and the staff window is free when no closure overlaps, at least one bay and one technician (shift covering the job) are free for `[start, start + duration)`, and the job ends inside hours on the same date. Capacity is the smaller of the free bay and technician counts. Cost per day: slots × (bays + technicians) × that day's bookings and blocks.
3. Alternatives: same day first, nearest to the requested time on either side, then later days in date and time order, up to `count`, within `withinDays` and the horizon, skipping times the vehicle is already booked. The search stops when less than 250 ms of the deadline is left.
4. Availability reads take no locks and can be a moment stale; the booking transaction is the final word. All reads go to the one primary.

### Data flow: other paths

- **Cancel.** One transaction: `UPDATE … SET status = 'cancelled' WHERE id = ? AND status = 'confirmed' AND dealership_id = ANY(staff dealerships)`, then a cancellation row and an audit entry. It frees capacity, so it takes no advisory lock. A repeat returns the cancelled appointment; staff may cancel after the start. The inserts take foreign-key locks on `staff_member` and `dealer_group`, so an outside transaction holding those rows can deadlock a cancel, which then answers 500 without a retry. Only a writer outside the API can cause that.
- **Day board.** Bays, technicians and one local day's appointments, cancelled ones included. Blocked time is not drawn (known defect).

## 10. Deep dives

### 10.1 Concurrency: one lock per dealership

**The problem.** Three exclusion constraints guarantee no overlap. On insert, Postgres checks the row against rows other transactions inserted but have not committed, and waits for them. A row is written before it is checked, so two bookings can each write their row and then wait for the other: a deadlock, detected after `deadlock_timeout` (1 s default) by cancelling one. From a design-phase run: "Process 88 waits for ShareLock on transaction 920; blocked by process 73. | Process 73 waits for ShareLock on transaction 919; blocked by process 88."

**The fix.** The Postgres manual: "The best defense against deadlocks is generally to avoid them by being certain that all applications using a database acquire locks on multiple objects in a consistent order." Booking locks in one fixed order: the key row, identity locks sorted, a known vehicle's row, then `pg_advisory_xact_lock` for the dealership. Under that lock it re-reads the day, so its candidates are free when tried. Each still runs in a savepoint: if a write bypassed the lock, a clash on the bay or technician moves to the next candidate, and a clash on the vehicle ends the attempt. A booking holds one dealership lock; the designed reschedule and merge hold several, in ascending id order. The dealership lock is the main guard: it removes the deadlocks and keeps the check of absences, outages and closures current, which no constraint covers. The constraints are the backstop for bay, technician and vehicle overlaps.

**Comparing the options.** The options were first compared before the build. They were compared again after it with a fairer test, which reads the free bays and technicians first, as the API does, and pauses a random moment before each retry. The numbers below are from that second test:

- One laptop, Postgres 18, 40 connections, 8 bays, 8 technicians, 300 vehicles, 1,000 requests.
- "Spread" is 20 days of bookings, one or two runs each. "Two hours" is all requests for two hours of one day, with 16 places. "Same hour" is 40 requests at once for one hour, 25 times over. The first three rows had three or four runs of the two crowded tests, the others one or two.
- A request is "lost" when it ends in an error after its last retry. Runs that got stuck were stopped, most of them after 75 s, and some had stopped taking new requests before that. Where a cell gives a smaller number of requests, that is how many were handled.
- No run that finished ended with an overlap.
- The load is far above a real dealership's. It tests for deadlocks and says nothing about capacity.

| Approach                                     | Spread                   | Two hours                                                        | Same hour                                                               | Result                                                                                                     |
| -------------------------------------------- | ------------------------ | ---------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Advisory lock per dealership**             | **3.4 s**                | **0.7 to 1.1 s**                                                 | **1.2 to 1.3 s**                                                        | **built: one locking rule for every write; bookings at one site queue**                                    |
| Ordered row locks vehicle → bay → technician | 1.1 s                    | 0.5 s                                                            | 1.9 to 2.0 s                                                            | faster in two of the three tests, with more lock rules to get right; the next step if a site gets too busy |
| No lock, retry deadlocks up to 3×            | 1.3 s                    | 1.2 s once; three of four runs not done after 75 s               | two of three runs not done after 75 s; the third lost 41 of 57 requests | rejected                                                                                                   |
| No lock, no retry                            | 0.3 s                    | 80 s for 194 requests, 93 lost                                   | 26 s, 38 requests lost                                                  | rejected                                                                                                   |
| SERIALIZABLE + retry                         | 2.2 s, 279 requests lost | 67 s for 166 requests, 77 lost; a second run not done after 75 s | not done after 75 s                                                     | rejected                                                                                                   |

The first comparison also covered locks per resource per day, a table with one row per resource and quarter hour, and `NOWAIT` locks. The first two were faster than the dealership lock. Locks per day complicate jobs near midnight, and the table is a second copy of the bookings. `NOWAIT` refused bookings that would have fitted.

Status changes race too. In the first comparison, with 10 sessions flipping bookings between confirmed and arrived while 600 bookings arrive, no locks gave 460 booking deadlocks and 198 status deadlocks. With both sides locking there were none. So the designed status path takes the dealership lock.

**Candidates.** From the re-read under the lock: active bays of the type and qualified technicians on shift, minus any booked, absent or in outage. Pairs are ordered by the bay's and technician's bookings that day, random tie-break, capped at 24. The refusal reason comes from the same free set: no free bay `no_bay`; no technician `no_technician`; vehicle already booked `vehicle_busy`; free pairs that all hit a constraint `taken`.

**Time budget.** Each booking and cancel has a 5 s deadline. Each route that only reads has 5 s for all its queries together, counted from before the wait for a connection, and the staff check that runs first has its own 5 s, so one request can take about 10 s at worst. Before each lock and group of statements the service sets, transaction-locally, `lock_timeout` to the smaller of 2 s and the time left and `statement_timeout` to the time left (the manual: "The time limit applies separately to each lock acquisition attempt"). A timeout (`55P03`, `57014`) or the deadline gives `503 RESOURCE_BUSY`. A pool connection wait has its own 2 s limit. `transaction_timeout` is not used: it terminates the connection, and the manual warns poolers "may not react well to unexpected connection closure". A deadlock (`40P01`) is retried once on booking and counted in a metric; a second one answers 503. Cancel does not retry. `40001` cannot occur under READ COMMITTED.

The lock's key is a 32-bit hash of the dealership id. If two dealerships ever shared one, their bookings would wait for each other and still be correct.

Settings: `BOOKING_DEADLINE_MS`, `LOCK_WAIT_MS`, `CANDIDATE_CAP`, `DB_POOL_MAX`, `DB_CONNECT_TIMEOUT_MS`; the lock scope is fixed in code.

**Fixed rules.** Constraints, `CHECK` and composite foreign keys stay; READ COMMITTED set on each booking and cancel transaction (reads use the Postgres default, which is the same); one lock order; transaction-scoped locks only; no external calls inside a transaction. Migrations run as the owner user on a direct connection, never through a transaction-mode pooler, because Kysely's migrator takes a session-level advisory lock (Kysely 0.29.9 source: `pg_advisory_unlock` in `releaseMigrationLock`).

The vehicle row locks with `FOR NO KEY UPDATE`: it blocks competing bookings and deletion and lets other tables insert rows that reference it (measured on a bay row: `FOR UPDATE` blocked such an insert; `FOR NO KEY UPDATE` did not). Postgres 18's `WITHOUT OVERLAPS` keys cannot replace the partial constraints: they cannot skip cancelled rows (measured on 18.4).

**Tested after the build**, on one laptop: two API instances on one database (14 races, created equalled capacity each time, 0 overlaps); PgBouncer 1.26.2 in transaction mode (locks, transaction-local timeouts and duplicate keys held; the limit on reads was tested with 1.26.1); a Postgres restart under load (requests in progress failed with 500, the API kept running, and every request started after Postgres was back succeeded). Not tested: older PgBouncer, a crash while holding locks, the built code on Postgres 17 or 19, a lock queue deep enough to fill the pool. Requests waiting on one dealership's lock each hold a connection (20 per process), so a busy dealership could starve others on the same process (reasoned, not measured).

### 10.2 Time and daylight saving

- A dealership stores an IANA zone; opening hours and shifts are local wall-clock times. Clients send dealership-local date-times; the API stores the local value, the zone and the derived UTC range.
- The driver returns `date`, `timestamp` and `timestamptz` as strings, parsed with Temporal; sessions run with `TimeZone=UTC`; nothing passes through JavaScript `Date`. API tests run under `TZ=Pacific/Kiritimati`.
- The end is the start instant plus the duration as elapsed time; the local end must fall on the same date inside that day's hours, so a job never crosses midnight. Seeded zones change clocks at night, so no job spans a transition in practice.
- A local time that does not exist (spring gap) or exists twice (autumn overlap) is refused with `DST_GAP` or `DST_OVERLAP`: the API resolves it with `earlier` and `later` disambiguation and compares. Postgres silently resolves both (measured: 01:30 London on 2026-03-29 became 02:30 BST; on 2026-10-25, the later 01:30 GMT), so resolution happens in the application.
- Node 26 has a global `Temporal`; Node 24 does not (measured), one reason for Node 26.
- "Now" comes from an injected clock, so rules test deterministically.

### 10.3 Repeated requests (idempotency)

- Every booking needs an `Idempotency-Key` (1 to 64 letters, digits, `_` or `-`; 400 if missing), scoped per staff member.
- The key row is inserted first, inside the booking transaction, before any rule runs. A parallel repeat blocks on the key until the first transaction ends: after a commit it replays the stored answer; after a rollback the repeat makes the booking; past the 2 s lock wait it gets 503. Key and booking commit or roll back together, so a crash cannot strand a key, and no lease or fencing token is needed.
- A 201 stores only the appointment id; the replay rebuilds the body from current rows (current status, no stored personal data) and re-checks the staff member's access. Refusals and rule answers (404, 409, 422) are stored as sent and replay byte for byte, after the same access check. Validation errors, 500 and 503 are not stored, so a retry runs again. A refusal stays with its key: to try the same booking again after a refusal, send a new key. A replayed refusal keeps the first request's ID in its body, while the `x-request-id` header has the new one.
- The fingerprint is an HMAC-SHA-256 of the validated body in canonical JSON form; the same key with another body gets 422 `IDEMPOTENCY_KEY_REUSED`. Upper and lower case in an id count as the same.
- Rows never expire: the purge job is designed, not built, and the API's database user cannot delete (known defect).
- The web app keeps its key while in flight and after a timeout, network error or 5xx, takes a new key after any final answer or form change, and resends once on a timeout or network error.

### 10.4 Vehicle identity

A vehicle has an internal id and a list of identifiers as typed. Only a valid VIN joins a booking to an existing record. A car booked by its plate alone gets a new record each time, so it has no history and the check for a car booked twice cannot see it. Plates move between cars, and a wrong join would be permanent while merging is unbuilt. Detail: [appendix A](#appendix-a-vehicle-identity).

### 10.5 Personal data

Built: contact details in their own tables, no personal data in logs or traces, and an audit trail without contact details or car numbers. Export, erasure and retention are designed, not built. Detail and legal basis: [appendix B](#appendix-b-personal-data).

### 10.6 Permissions

- A staff member belongs to one dealer group and is linked to dealerships. Every `/api` route resolves them from `x-dev-staff-id` (401 without a known id) and checks their dealerships; anything else answers 404, revealing nothing. Request keys are scoped per staff member.
- The stand-in staff header is for development and tests: anyone who reaches the API can act as any seeded staff member. Compose publishes every port on 127.0.0.1 only, and `pnpm dev` listens on the same machine only. The API accepts the header only when `DEV_STAND_IN_AUTH=true`, and with that set it refuses to start unless `NODE_ENV` is `development` or `test` (unset counts as `development`). Audit and logs already read "who" from it, so login will swap only the source.
- API clients are designed: one per calling system with hashed, rotatable keys and allowed dealerships; non-staff clients see and cancel only their own bookings and never see other people's details; per-client rate limits.

### 10.7 Designed write paths

None of these are built. Each follows the same lock order as a booking.

- **Status change.** Lock the vehicle row, then the appointment row (re-checking the vehicle), then the dealership lock, then update; any update of a live row re-checks all three constraints.
- **Reschedule.** One transaction: lock the vehicle, then the old appointment guarded by `WHERE status = 'confirmed'`, cancel it, book the new time under the same vehicle lock; if nothing fits, everything rolls back. A move between dealerships takes both dealership locks in ascending id order.
- **Vehicle merge (one-way).** Staff confirm "same car". Lock both vehicle rows in ascending id order, then the moved appointments, then every dealership lock involved in ascending order; move bookings and identifiers; resolve overlapping live bookings by keeping one and cancelling the other. No undo.
- **Erase.** Wipe every personal field listed in the designed registry ([appendix B](#appendix-b-personal-data)) and, after staff confirm, cancel the customer's future bookings; it updates appointments, so it follows the booking lock order.

## 11. Technology choices

The stack is partly a chance to try some of these tools. Most of it could have been done another way: NestJS and Prisma would have worked too.

"Probed": a throwaway project exercised the claim; "read": the source was read; "convention": a common default.

| Technology                                                                                               | Reason                                                                             | Evidence                                                                                    | Also considered                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| TypeScript 6.0.3                                                                                         | typed end to end; typescript-eslint's peer range stops below 6.1                   | read (npm peer range)                                                                       | TS 7 (lint tooling not ready)                                                                                       |
| Node.js 26 (`node:26-alpine`)                                                                            | active LTS since 2026-10-28; built-in `Temporal`                                   | read (nodejs/Release); probed (Node 26.15.0 rejects 01:30 London on both 2026 change dates) | Node 24 (maintenance since 2026-10-20; no `Temporal`)                                                               |
| pnpm 12.29.0 workspaces: `apps/api`, `apps/web`, `packages/contract`                                     | one repo, shared schemas                                                           | probed                                                                                      | Turborepo (no build graph to need it), Deno (not tried)                                                             |
| Fastify 5 + Zod 4 + fastify-type-provider-zod + @fastify/swagger                                         | one schema validates, types the handler and generates OpenAPI                      | probed                                                                                      | NestJS on Fastify (works too, with more setup for one small service)                                                |
| Postgres 18                                                                                              | exclusion constraints, ranges, savepoints, advisory locks; supported to 2030-11-14 | probed (same constraint behaviour on 17, 18, 19); tests run on 18 only                      | 19 (new, preview on Azure), 17 (support ends 2029-11-08)                                                            |
| Kysely 0.29.9, hand-written migrations                                                                   | typed SQL; SQLSTATE and constraint name as fields; typed savepoints                | probed                                                                                      | Prisma 7 (works too; the constraint name is only in the error text)                                                 |
| Zod schemas shared from `packages/contract`                                                              | frontend and backend use the same schemas and types                                | probed                                                                                      | OpenAPI client codegen (openapi-typescript in maintenance mode since 2026-09-19, issue #2874; fails on TS 7, #2841) |
| React + Vite + TanStack Query; one page, no router or form library                                       | thin client with server-state caching                                              | convention                                                                                  | server rendering (not needed)                                                                                       |
| Vitest, Testcontainers (`postgres:18-alpine`), MSW                                                       | real Postgres per test file; web tests against a mock API                          | probed                                                                                      | mocks for concurrency (prove nothing about Postgres); mutation testing (dropped)                                    |
| OpenTelemetry NodeSDK, @fastify/otel, http/pg/pino instrumentation, Prometheus exporter, Jaeger v2, pino | one stack for traces and metrics; request ID is the trace ID                       | probed                                                                                      | grafana/otel-lgtm (3.82 GB, 16 s start), prom-client (deprecated, a second stack)                                   |
| libphonenumber-js; ESLint `strictTypeChecked`; Prettier                                                  | phone normalisation per country; lint; format                                      | convention                                                                                  |                                                                                                                     |
| GitHub Actions on hosted runners                                                                         | standard runners                                                                   | read                                                                                        | self-hosted runner                                                                                                  |

## 12. Alternatives considered and abandoned

| Alternative                                                         | Reason dropped                                                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Check availability, then insert                                     | race between check and insert; no database backstop                                                                                     |
| Unique key on (resource, slot start)                                | misses overlapping ranges with different durations                                                                                      |
| Ordered row locks vehicle → bay → technician                        | usually faster, slower when many ask for the same hour at once, and more lock paths to get right on every write; the measured next step |
| Request key with a lease and fencing token in its own transaction   | the key row inside the booking transaction needs neither                                                                                |
| Joining records on chassis or authority-issued numbers              | a wrong join is permanent while merge is unbuilt                                                                                        |
| Merge with undo                                                     | more than the problem needs                                                                                                             |
| Lasting customer and vehicle ownership link                         | stale links leak a new owner's bookings to an old owner                                                                                 |
| One site-wide lock row (seen in ERPNext)                            | serialises the whole system                                                                                                             |
| Relying on deadlock retries, or on SERIALIZABLE, in place of a lock | both broke down when many wanted the same few hours ([section 10.1](#101-concurrency-one-lock-per-dealership))                          |

## 13. Observability

- **Logs.** pino JSON through Fastify. Every request line carries the request ID, and lines after the staff check also carry the staff id. Request and response bodies, client IP and port are not logged; redaction of contact and vehicle fields is a second layer.
- **Metrics** (OpenTelemetry, Prometheus exporter on internal port 9464): `booking_attempts_total` by outcome (requests that reach the booking service), `booking_refusals_total` by reason, `booking_lock_wait_seconds` by lock (idempotency, identity, vehicle, dealership), `booking_duration_seconds`, `booking_deadlock_retries_total` (expected 0; any increase is a bug signal), `db_pool_connections` by state, and HTTP request times by route. No customer, vehicle or dealership label.
- **Traces.** Spans for the HTTP request, named Fastify hooks, each SQL query, `booking.transaction`, each `booking.lock`, each `booking.candidate` with its outcome, and `booking.alternatives`, sent over OTLP to Jaeger. The request ID is the trace ID, so `/trace/<x-request-id>` opens it. Exception and status messages are not exported.
- **Server-Timing.** `db` and `lock` durations per response (`db` already includes `lock`), behind a setting on in compose and development; the inspector shows them.
- **Health.** `/health`; `/ready` checks the database and migrations, else 503 with the reason.
- **Audit trail.** `audit_entry`, separate from logs, for customer and vehicle creation, booking and cancel (fields in [section 4](#4-domain-model)). The API's database user can add and read entries, and cannot change or delete them.
- **Service level (proposed).** Booking requests answered without a 5xx (4xx refusals are correct answers): 99.5% per month; p95 under 500 ms. Alerts: database unreachable, 5xx rate, `RESOURCE_BUSY` rate, any deadlock retry, pool waiting count, failed backup.

## 14. Security and compliance notes

- Staff identity: [section 10.6](#106-permissions).
- The API connects as `app`: select, insert, update; no delete, truncate, schema change, change to an audit entry, or writes to the migration tables (tested). Migrations, seed and reset use `owner`, which the API never receives.
- Secrets come from the environment; no `.env` file is committed or read; values in package scripts and compose are for development.
- Database errors never reach clients. Bodies are capped at 16 KiB; request objects are strict; control characters below U+0020 are refused in text fields.
- `/metrics` is on an internal port; `/docs` is public (contract only). The image ships built output only.
- Under the GDPR, each dealer group is controller and the platform processes on its behalf (Art. 28); a breach is reported to the controller without delay for its 72-hour notice (Art. 33); whether a DPIA is required (Art. 35) is the controller's call, and this document lists the data and flows it needs.

## 15. Testing strategy and CI

| Test layer                                                         | Coverage                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract (26 tests)                                                | request shapes, ids in any letter case, local dates and times, VIN format and US check digit, contact rules                                                                                                                                                                                                                                                                     |
| API unit                                                           | time rules (window, grid, hours, closures, DST gap and overlap), day model, free starts, alternatives ranking, normalising, lock keys, deadlines                                                                                                                                                                                                                                |
| API integration, real Postgres (Testcontainers; code run as `app`) | constraints per status (cancelled frees; arrived and completed block), composite keys, privileges, customer and car matching, booking, refusals, alternatives, replays, cancel, day board, readiness; no personal value in logs or spans                                                                                                                                        |
| Concurrency (13 tests)                                             | capacity-1 slot gives exactly one booking; a larger slot fills exactly; booking against cancel; bookings queued behind cancels use every freed slot; booking against blocked time in both orders; one key in parallel books once; one key, another body; refusals never starve the pool; first bookings for one VIN create one vehicle; interleavings forced through `pg_locks` |
| Web (141 tests, MSW)                                               | request key handling (double submit, timeout, retry), dealership-local time in any browser zone, switching staff, the day board and cancelling, inspector, race button                                                                                                                                                                                                          |

**How the concurrency tests run.** They use a 30 s booking deadline and lock wait, set in test configuration only, so a slow machine cannot turn a refusal into "busy". The "busy" answer is tested with a lock held on purpose or a fake clock. The race against blocked time uses a writer that exists only in the tests, because the endpoint is not built.

**Production limits.** The race tests were also run ten times with the real 5 s and 2 s limits: 130 of 130 passed with no unexpected busy answer, overlap or deadlock. The slowest booking took 1.13 s against the 2 s lock wait, on one machine.

**Removing the guards.** To see whether the tests notice, the code was changed on purpose, one guard at a time, and the 13 race tests were run again:

| Removed                                                | Result                                                                              |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Dealership lock                                        | 8 of 13 fail; four of those fail because they wait to see that lock                 |
| Reading the day again under the lock                   | 4 of 13 fail, and some free places go unused                                        |
| Identity locks                                         | 1 of 13 fails: 20 vehicle records for one car                                       |
| Each of the three exclusion constraints, one at a time | all 13 pass, because the lock alone prevents the overlap; the constraint tests fail |

**Speed.** Measured once, on one laptop, with ten clients for two minutes and the load script in the repository.

| 95% finish within             | About 10 requests a second | 244 requests a second, no pauses |
| ----------------------------- | -------------------------- | -------------------------------- |
| All requests                  | 31 ms                      | 99 ms                            |
| Bookings                      | 35 ms                      | 113 ms                           |
| Bookings with suggested times | 42 ms                      | 130 ms                           |
| Slowest request               | 138 ms                     | 246 ms                           |

No request failed, and a separate check of the database found no overlapping bookings.

**CI.** GitHub Actions runs the type check, lint, all tests, the format check, and two checks that the API document and the database types still match the code. It runs on every pull request and on pushes to `main`. On pull requests it also builds the image and checks the compose stack. The race script and the walkthrough are run by hand.

## 16. Scale, failure modes and deployment

### When something fails

| Failure                               | What the client sees                                                | What protects the data                                                            |
| ------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| The answer is lost on the way back    | nothing; sending the same request again returns the same answer     | the request key is saved in the booking's transaction; tested                     |
| The API stops during a booking        | a dropped connection; the same request can be sent again            | the transaction rolls back, key included. Killing the process has not been tested |
| A lock or query takes too long        | 503 "busy" with `Retry-After`                                       | a booking or cancel rolls back, and nothing is saved                              |
| Postgres drops a connection in use    | 500 for that request; the API keeps running                         | the transaction rolls back; tested with a restart under load                      |
| Two bookings deadlock                 | a normal answer if the one retry works; 503 after a second deadlock | the lock order is meant to prevent it; a metric counts it                         |
| A write skips the lock                | a refusal, or another bay and technician                            | the exclusion constraints                                                         |
| An outside program deadlocks a cancel | 500                                                                 | the cancel rolls back and can be sent again                                       |
| The database is unreachable           | 500 or 503; `/ready` answers 503                                    | a booking is saved whole or not at all; the same request can be sent again        |
| The trace or metrics service is down  | nothing                                                             | bookings do not depend on it                                                      |

### Scaling and deployment

- **Replicas (designed).** A hot standby cannot take row locks ("row locks cannot be taken without updating the underlying data files"), so bookings write on the primary; replicas may serve slightly stale availability. Today one Postgres serves everything.
- **Partitions and sharding (designed).** An exclusion constraint on a partitioned table "must include all the partition key columns" compared "for equality (not e.g. &&)". Partition and shard by dealer group, never by dealership (the vehicle constraint spans a group's sites) or time. Everything one booking writes lives in one group; the service, bay type and skill lists it reads are shared. Archiving old completed rows is designed, not built.
- **Poolers.** Only transaction-scoped locks and settings; PgBouncer 1.26.2 transaction mode tested ([section 10.1](#101-concurrency-one-lock-per-dealership)).
- **Backups (designed).** Constraints come back with the schema; locks are never backed up. A point-in-time restore loses later bookings: contact those customers and re-apply erasures.
- **Regions (designed).** One write region per dealer group; the `region` column exists.
- **Failover (designed).** Managed Postgres with a synchronous standby (RPO 0) and automatic promotion (RTO target 5 minutes); in-flight requests fail with 500 or 503, and clients can send them again under the same key. No failover drill has run.
- **Deployment (built, local).** `docker compose up --build` starts Postgres 18, a one-shot migrate-and-seed step (owner user, direct connection), the API (one image of built output, also serving the web build), Jaeger and Prometheus, all on 127.0.0.1. Configuration is by environment variables; 20 pool connections per process; on SIGTERM the API closes the server, the pool, then flushes telemetry within 2 s. Indexes beyond the constraints: `appointment (dealership_id, starts_at)`, `blocked_time (dealership_id, ends_at, starts_at)`, `vehicle_identifier (dealer_group_id, type, normalised_value)`, `customer_contact` email and phone, GIN on `audit_entry.customer_ids`.
- **Reference data.** Bays, technicians, shifts, qualifications, hours, service types and blocked time come from a seed that inserts once and skips existing data, so seeded absences keep their first dates (`docker compose down -v` resets them). An audited admin API is designed, not built.
- **What breaks first (a judgement, not measured).** Most likely pool exhaustion behind one dealership's lock queue. After that: day reads on a large group; constraint-index growth; the dealership lock at a very busy site. Next steps: ordered bay and technician locks or a slot-claim table, read replicas, archiving.

## 17. Built vs designed

Nothing in the right column can be used yet. Two parts have some groundwork in the code: the online lead and grid rules are written and unit-tested, and the schema accepts `arrived` and `completed`. No request can reach either.

| Built                                                                                                                     | Designed, not built                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Booking: dealership lock, candidates in savepoints, three exclusion constraints, request key, opt-in alternatives         | `requested` holds; per-channel confirmation policy; ordered bay and technician locks                                                                                                                                                                              |
| Cancel (staff, guarded, audited); day board for one local day                                                             | reschedule; arrived, completed, no-show; correcting a contact (GDPR Art. 16)                                                                                                                                                                                      |
| Time zones, DST refusal, staff window, opening hours, slot grid for free starts                                           | online rules (2 h lead, grid); recompute after zone-rule changes                                                                                                                                                                                                  |
| Shifts, absences, outages, closures as seed data, used by availability and booking                                        | block-time endpoint; blocked time on the day board                                                                                                                                                                                                                |
| Stand-in staff header, scoped to the staff member's dealerships                                                           | staff login; API keys; customer site and partner channels; rate limits                                                                                                                                                                                            |
| Identifiers stored as given; VIN format and US check digit; VIN-only matching; ambiguity refusal                          | vehicle search (identifier in the body, never in the URL); adding and retiring identifiers; identifier status, dates, verification; dated plates; duplicate prompt; one-way merge; owner relationships; staff choosing between matching customers; customer merge |
| Contact tables, copies as given, audit trail without personal values, log and trace privacy, region and retention columns | registry; export; erasure; retention purge; key purge; privacy-notice version; field encryption; in-country hosting                                                                                                                                               |
| Health, readiness, OpenAPI, metrics, traces, Server-Timing, request ID as trace ID                                        | dashboards, alert rules; a trace link in the web app; showing why a bay and technician were picked                                                                                                                                                                |
| Thin staff web app: booking form, day board, debug pane                                                                   | printouts; CSV export, with formula characters escaped and date limits; admin screens and API                                                                                                                                                                     |
| Seed: two dealer groups, three dealerships, two zones; compose stack                                                      | waiting list; tests that kill the process; Postgres 17 and 19 in CI                                                                                                                                                                                               |

Main known defects. [Known limits](../README.md#known-limits) in the README has the smaller ones, and [section 16](#16-scale-failure-modes-and-deployment) covers scaling:

- A phone number that has changed hands can attach a booking to its previous owner's record.
- Request keys never expire.
- The day board does not draw blocked time, so a bay in outage looks free there; the server still refuses the booking.
- A cancel deadlock answers 500 without retry.
- `retention_days` and `region` are never read.

## 18. How GenAI was used in the design phase

I used Claude Code for the design. It did the research, laid out options with a recommendation, ran small experiments and wrote things down. I made the final product, scope and lock-scope decisions, often by accepting or changing a recommendation. A second Claude session gave advice on scope and looked for gaps in the plan.

### Working through a topic

Most topics went roughly like this:

1. Either of us raised the topic. The agent researched it and listed the options.
2. I asked questions, corrected assumptions, and picked an option or asked for more research.
3. The decision went into a log with who made it and the evidence behind it.
4. If a later finding contradicted a decision, the topic was reopened.

### Some of the topics

| Topic                 | Agent's part                                                                             | My part                                                                                                                                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Technology stack      | compared Prisma with Kysely, and Fastify with NestJS on Fastify, in small working probes | asked for reasons that had been tried or read, asked about NestJS, then approved the stack                                                                                                                           |
| Garage business       | researched dealer and garage software, and read ERPNext's booking source                 | asked for the industry research and the ERPNext study; set one booking core for every channel, with suggested times optional on the request                                                                          |
| Locking               | benchmarked the options and checked every path that writes bookings                      | questioned the reasoning, asked for the other write paths and for scaling to be covered, and approved one lock per dealership after the tests                                                                        |
| Car identity          | researched VIN and plate rules in several markets, and noted the ones it could not read  | asked about plates that change cars, older cars, and a customer who phones first and then walks in; asked for identifiers to be stored the way platforms store passports; chose that only a valid VIN joins a record |
| Customers and records | proposed the data model                                                                  | separated a car's history from its owner's, and turned "who entered it" into an audit trail                                                                                                                          |
| Workshop rules        | proposed defaults for bays, skills, shifts and closures                                  | approved shifts and outages, and asked for the services a dealership offers to be kept apart from its staffing                                                                                                       |
| Personal data         | read the GDPR, and Vietnam's data law in translation                                     | asked for the legal basis of each feature and which values get wiped                                                                                                                                                 |
| Scope                 | sorted the features into build, design only, and notes                                   | asked whether we were over-engineering, agreed to freeze the design, approved the cut, turned down merge undo and a complicated retry flow, moved tracing into the first build, and added the debug pane             |
| Reviews               | ran two cold reviews of this document and three rounds on the build plan                 | brought in the outside reviews, asked for the adversarial review, and asked whether the plan had been reviewed before the build started                                                                              |

### Checking the output

- Facts were read at the source where possible. Where only a translation or a secondary source was available, the notes say so.
- Database behaviour, clock changes and library limits were mostly tried before the design relied on them.
- The lock comparison came from a benchmark on one laptop, so it shows the order of magnitude. It was repeated after the build with a fairer test, which changed the numbers and not the choice.
- The claims a decision rested on were usually run or read a second time.
- Two Claude agents read the document cold, one checking whether a build plan could be written from it and one trying to break it. I also had it reviewed by Gemini models, in three separate runs and a follow-up round. Codex was unavailable for this run.
- Findings were fixed, answered, or declined with a reason. They included missing lock rules for some write paths, a request key that could stay stuck after a crash, and an API key exposed in the browser.
- The agent kept a log of its own mistakes and how each one was caught.

After the build, the document was checked against the code again. The implementation phase is covered in the [README](../README.md#ai-collaboration-narrative).

## 19. Assumptions and open questions

The brief leaves these points open.

### Booking

| Question                         | Assumption                                                                                                                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who "a user" is                  | dealership staff, through the API or the small web app; a customer site and partners use the same API later                                                                                   |
| How long a job takes             | a fixed time per service type, one service per appointment                                                                                                                                    |
| When a booking is confirmed      | at once                                                                                                                                                                                       |
| How early or late staff can book | from the current minute up to 60 days ahead, at any minute; they can also cancel after the start. Online channels are designed with a 2 h lead, the time grid, and cancelling until the start |
| When nothing is free             | up to 24 free bay and technician pairs are tried, then a refusal with a reason and, when asked, the nearest free times. There is no waiting list                                              |
| Changing a booking               | not possible; cancel and book again                                                                                                                                                           |
| How times are sent               | dealership-local date and time; times skipped or repeated by a clock change are refused                                                                                                       |

### Workshop

| Question                              | Assumption                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| What "qualified" means                | the technician holds the service type's skill on that date and is on shift for the whole job |
| How many technicians and bays per job | one of each for the whole job, fixed at booking. Many workshops assign them on the day       |
| Which bay and technician are chosen   | the system picks the least booked that day, at random when equal; staff cannot choose        |
| Whether bays differ                   | yes; a service needs one bay type                                                            |
| Time between jobs                     | none; one job can start when the last one ends                                               |
| Technician hours                      | one shift per weekday; a break has to be entered as blocked time                             |
| Whether the car model matters         | no; make, model and fuel type are not asked                                                  |
| Jobs longer than a day                | not supported; a job starts and ends inside one day's opening hours                          |

### Customers, cars and access

| Question                           | Assumption                                                                                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unknown customer or car            | created during the booking; stored records are never overwritten                                                                                                                                                   |
| How a customer is matched          | by email, then by phone, and the oldest record wins; one of the two is required, with a name. A phone number that has changed hands can match its previous owner. Staff choosing between matches is left for later |
| How a car is matched               | only by a valid VIN; a car known only by its plate gets a new record each time, so duplicates are possible                                                                                                         |
| One customer with several cars     | can book them at the same time; only the car is checked for overlap                                                                                                                                                |
| Login and roles                    | a stand-in staff header names a staff member, limited to their dealerships; login and API keys are designed                                                                                                        |
| Which countries' legal rules apply | the UK and Vietnam as examples                                                                                                                                                                                     |

### Open questions

- What normal load is, and whether the targets in [section 3](#3-requirements) fit it.
- Whether fixing the bay and technician at booking suits every workshop.
- Legal readings (VIN as personal data, retention periods), for each dealer group's counsel.

## Appendix A. Vehicle identity

Vehicles are not keyed by VIN. Pre-1981 cars have no 17-character VIN; Japanese cars carry chassis numbers; the UK DVLA allocates its own VIN where none exists and issues "Q" plates when identity is in doubt; a US VIN is unique only within a 60-year window; UK private plates move between cars ("assign the number to another vehicle as soon as you've applied to take it off", gov.uk).

- A vehicle is an internal id within a dealer group with a list of identifiers: type, optional country, the **raw value as typed** and a **normalised value** (upper case, letters and digits only). The shape follows FHIR's `Identifier`, which notes a value "may be normalized for comparison purposes (e.g. removing non-significant whitespace, dashes, etc.)".
- **VIN format.** A `vin` must be, after removing spaces and hyphens, 17 characters of the ISO 3779 alphabet (no I, O, Q); with country `US` the check digit (49 CFR 565.15) must match; else 400. Pre-1981 and non-ISO numbers go in as `chassis`. The web form has no country field, so the check digit applies only to API requests sending `country: "US"`.
- **Only a VIN joins.** A valid VIN matching one record attaches the booking to it; other identifiers never join, so a plate alone creates a new record. They are saved on the vehicle only when the booking creates it, and otherwise only on the appointment. VINs matching two records give 409 `VEHICLE_AMBIGUOUS`. Merge is one-way and unbuilt, so a wrong join would be permanent while a duplicate can be merged later.
- **First-time creation is serialised** by sorted advisory locks per (dealer group, identifier type, normalised value) and per normalised email and phone. `vehicle_identifier` has no unique index, so these locks are the only guard (a break test without them gave 20 records for one VIN).
- A booking never updates a matched record; identifiers as given are copied onto the appointment.
- **Designed, not built.** Identifier status (`current`, `replaced`, `temporary`, `entered_in_error`), validity dates and staff verification; dated plates, so a plate search returns every car that carried it; a duplicate prompt; one-way merge with the kept record pre-selected (staff-confirmed identifier, then VIN, then more bookings, then older), identifiers from both kept, overlapping bookings resolved in the same step.
- **Customer and vehicle histories stay separate**: the only link is the appointment's contact. A dated owner, keeper or driver relationship can be added later and must never grant access to bookings someone else made.

## Appendix B. Personal data

Name, email, phone, VIN, plate, booking history, and technician and staff names are personal data. The EDPB says vehicle data becomes personal "by cross-referencing with other files and especially the vehicle identification number (VIN)"; Vietnam's Decree 356/2025, Art. 3.7, lists the plate number as basic personal data. The UK and Vietnam are example markets; the UK GDPR follows the EU articles cited.

Built:

- Contact details in their own tables (GDPR Art. 25).
- No personal data in logs or traces: request and response bodies and client addresses not logged, exception and status messages kept off spans; tests search real log lines and spans for the real values (Art. 32; OWASP logging guidance).
- Audit trail without contact details or car numbers, with the customer ids each entry concerns, indexed (Art. 5(2)).
- Retention period and hosting region per dealer group as columns, not yet read (Art. 5(1)(e); Vietnam Law 91/2025 Art. 20).

Designed, not built: a registry giving every personal column "wipe on erasure" or "keep, unlink", with a test that fails on an unregistered column (Art. 30); erasure with a staff note on how the requester's identity was verified (Art. 17, 12(6); Vietnam Law 91/2025 Art. 14; Decree 356 Art. 5.4: reply in 2 working days, delete within 20); per-customer export of their own bookings (Art. 15, 20); a retention purge; a privacy-notice version on online bookings (Art. 13); audit of exports and prints.

What the designed erasure wipes:

| Data                                       | Wiped                                                                                         | Kept                                                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Customer contact, booking details copy     | name, email, phone                                                                            | internal id, "erased on" date                         |
| Vehicle identifiers and copies on bookings | plates                                                                                        | VIN and service history, unlinked, for the next owner |
| Cancellation reason                        | whole text                                                                                    |                                                       |
| Future bookings                            | cancelled after staff confirm                                                                 |                                                       |
| Appointment                                | link to the person                                                                            | time, service, bay, technician, status                |
| Audit entries, logs                        | nothing (no contact or car details stored)                                                    | customer ids                                          |
| Backups                                    | expire by retention; erasures re-applied after a restore from a ledger outside the backup set |                                                       |

The result is pseudonymised at best (the VIN may still link history). Keeping service history after erasure needs each dealer group's counsel to confirm; keeping it unlinked makes either answer a setting. Also left for later: notifying partners (Art. 19), application-level field encryption (`pgcrypto` moves data "in clear text" between server and client), crypto-shredding (no regulator found treating it as erasure), in-country hosting for Vietnam.

## Appendix C. Sources

- PostgreSQL manual (version 17 pages read; the design targets 18, whose pages say the same on these points): Explicit Locking (13.3), Range Types (8.17), Constraints (5.5), Hot Standby (26.4), Table Partitioning, lock and client settings. Index Uniqueness Checks (62.5) describes the wait-for-uncommitted-inserter rule for unique indexes; that exclusion constraints wait the same way rests on the deadlocks measured here. The hot-standby restriction names `FOR SHARE | UPDATE`; that it covers `FOR NO KEY UPDATE` is an inference.
- Node.js release schedule (github.com/nodejs/Release); openapi-typescript issues #2874 and #2841.
- PgBouncer feature table: pgbouncer.org/features.html.
- GDPR text via gdpr-info.eu: Art. 4, 5, 12, 13, 15, 16, 17, 19, 20, 25, 28, 30, 32, 33, 35.
- EDPB Guidelines 01/2020 on connected vehicles, v2.0.
- Vietnam Law 91/2025/QH15; Decree 356/2025/ND-CP (English translation).
- 49 CFR Part 565 (govinfo; eCFR text of 565.15 as of 2026-12-01); gov.uk pages on Q plates and private registration numbers.
- HL7 FHIR R5 data types (Identifier).
- pretix developer documentation, resource locking.
- ERPNext source and pull requests #57270, #59892 (frappe/erpnext).
