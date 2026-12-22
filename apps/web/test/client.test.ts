import { Appointment, Dealership } from "@app/contract";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { apiFetch } from "../src/api/client.js";
import { inspectorStore } from "../src/debug/inspector-store.js";
import { SEEDED_STAFF } from "../src/staff/seeded-staff.js";
import { staffStore } from "../src/staff/staff-store.js";
import { z } from "zod";

const Dealerships = z.array(Dealership);

const riverside = {
  id: "20000000-0000-4000-8000-000000000001",
  name: "Riverside",
  timeZone: "Europe/London",
  countryCode: "GB",
  slotMinutes: 15,
};

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  server.resetHandlers();
  inspectorStore.clear();
});
afterAll(() => {
  server.close();
});

const slotUnavailable = {
  type: "https://example.test/problems/slot-unavailable",
  title: "Slot unavailable",
  status: 409,
  detail: "The requested start is taken",
  code: "SLOT_UNAVAILABLE",
  requestId: "abc",
  reason: "taken",
};

test("client records an entry with request id and problem", async () => {
  const picked = SEEDED_STAFF[1];
  staffStore.select(picked.id);
  const seen: { staff: string | null; key: string | null }[] = [];
  server.use(
    http.post("/api/appointments", ({ request }) => {
      seen.push({
        staff: request.headers.get("x-dev-staff-id"),
        key: request.headers.get("idempotency-key"),
      });
      return new HttpResponse(JSON.stringify(slotUnavailable), {
        status: 409,
        headers: {
          "content-type": "application/problem+json; charset=utf-8",
          "x-request-id": "abc",
          "server-timing": "db;dur=3.5, lock;dur=1.25",
        },
      });
    }),
  );

  const result = await apiFetch({
    method: "POST",
    path: "/api/appointments",
    schema: Appointment,
    body: { any: "body" },
    idempotencyKey: "key-1",
  });

  expect(result.ok).toBe(false);
  expect(result.status).toBe(409);
  expect(result.requestId).toBe("abc");
  const entries = inspectorStore.getSnapshot();
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  expect(entry.requestId).toBe("abc");
  expect(entry.problem?.code).toBe("SLOT_UNAVAILABLE");
  expect(entry).toMatchObject({ method: "POST", path: "/api/appointments", status: 409 });
  expect(entry.serverTiming).toEqual([
    { name: "db", durMs: 3.5 },
    { name: "lock", durMs: 1.25 },
  ]);
  expect(seen).toEqual([{ staff: picked.id, key: "key-1" }]);
});

test("network failure recorded with status 0", async () => {
  server.use(http.get("/api/dealerships", () => HttpResponse.error()));

  const result = await apiFetch({ method: "GET", path: "/api/dealerships", schema: Dealerships });

  expect(result).toEqual({ ok: false, status: 0, requestId: null, problem: null });
  const entries = inspectorStore.getSnapshot();
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    method: "GET",
    path: "/api/dealerships",
    status: 0,
    requestId: null,
    problem: null,
    serverTiming: [],
  });
});

test("timeout recorded with status 0", async () => {
  server.use(
    http.get("/api/dealerships", async () => {
      await delay("infinite");
      return HttpResponse.json([]);
    }),
  );

  const result = await apiFetch({
    method: "GET",
    path: "/api/dealerships",
    schema: Dealerships,
    timeoutMs: 20,
  });

  expect(result).toEqual({ ok: false, status: 0, requestId: null, problem: null });
  expect(inspectorStore.getSnapshot()).toMatchObject([{ status: 0, requestId: null }]);
});

test("success body parsed by the schema", async () => {
  server.use(
    http.get("/api/dealerships", () =>
      HttpResponse.json([riverside], { headers: { "x-request-id": "ok-1" } }),
    ),
  );

  const result = await apiFetch({ method: "GET", path: "/api/dealerships", schema: Dealerships });

  expect(result).toEqual({ ok: true, status: 200, requestId: "ok-1", data: [riverside] });
  expect(inspectorStore.getSnapshot()).toMatchObject([{ status: 200, requestId: "ok-1" }]);
});

test("malformed success body is a failure with the real status", async () => {
  server.use(
    http.get("/api/dealerships", () =>
      HttpResponse.json([{ ...riverside, id: "not-a-uuid" }], {
        headers: { "x-request-id": "bad-1" },
      }),
    ),
  );

  const result = await apiFetch({ method: "GET", path: "/api/dealerships", schema: Dealerships });

  expect(result).toEqual({ ok: false, status: 200, requestId: "bad-1", problem: null });
  expect(inspectorStore.getSnapshot()).toMatchObject([
    { method: "GET", path: "/api/dealerships", status: 200, requestId: "bad-1", problem: null },
  ]);
});

test("success body that is not json is a failure with the real status", async () => {
  server.use(
    http.get("/api/dealerships", () =>
      HttpResponse.text("<html>proxy page</html>", { headers: { "x-request-id": "bad-2" } }),
    ),
  );

  const result = await apiFetch({ method: "GET", path: "/api/dealerships", schema: Dealerships });

  expect(result).toEqual({ ok: false, status: 200, requestId: "bad-2", problem: null });
  expect(inspectorStore.getSnapshot()).toMatchObject([{ status: 200, requestId: "bad-2" }]);
});

test("a request given a staff id sends it whoever is selected", async () => {
  staffStore.select(SEEDED_STAFF[1].id);
  const seen: (string | null)[] = [];
  server.use(
    http.get("/api/dealerships", ({ request }) => {
      seen.push(request.headers.get("x-dev-staff-id"));
      return HttpResponse.json([riverside]);
    }),
  );

  await apiFetch({
    method: "GET",
    path: "/api/dealerships",
    schema: Dealerships,
    staffId: SEEDED_STAFF[2].id,
  });
  await apiFetch({ method: "GET", path: "/api/dealerships", schema: Dealerships });

  expect(seen).toEqual([SEEDED_STAFF[2].id, SEEDED_STAFF[1].id]);
});

test("a problem with a code outside the contract keeps its raw body for the inspector", async () => {
  const unknownCode = { ...slotUnavailable, code: "SLOT_HELD_ELSEWHERE" };
  server.use(
    http.post("/api/appointments", () =>
      HttpResponse.json(unknownCode, {
        status: 409,
        headers: { "content-type": "application/problem+json" },
      }),
    ),
  );

  const result = await apiFetch({
    method: "POST",
    path: "/api/appointments",
    schema: Appointment,
    body: {},
  });

  expect(result).toMatchObject({ ok: false, status: 409, problem: null });
  const [entry] = inspectorStore.getSnapshot();
  expect(entry.problem).toBeNull();
  expect(JSON.parse(entry.problemBody ?? "null")).toEqual(unknownCode);
});
