import { CreateAppointmentRequest } from "@app/contract";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import { runRace } from "../src/debug/race.js";
import {
  appointmentAt,
  BOOKING_DATE,
  problemResponse,
  RIVERSIDE,
  ALIGNMENT,
} from "./booking-fixtures.js";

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

const template: CreateAppointmentRequest = {
  dealershipId: RIVERSIDE.id,
  serviceTypeId: ALIGNMENT.id,
  localStart: `${BOOKING_DATE}T09:30`,
  vehicle: { identifiers: [{ type: "vin", value: "TEMPLATE" }] },
  contact: { name: "Template", phone: "+44 20 7946 0000" },
};

interface Seen {
  key: string | null;
  body: CreateAppointmentRequest;
}

function isCreateRequest(value: unknown): value is CreateAppointmentRequest {
  return typeof value === "object" && value !== null && "vehicle" in value;
}

function recordingHandler(seen: Seen[], answer: (index: number) => Response, waitFor = 1) {
  let releaseAll: () => void = () => undefined;
  const allArrived = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });
  return http.post("/api/appointments", async ({ request }) => {
    const body: unknown = await request.json();
    if (!isCreateRequest(body)) throw new Error("not a booking request");
    seen.push({ key: request.headers.get("idempotency-key"), body });
    const index = seen.length - 1;
    if (seen.length >= waitFor) releaseAll();
    await allArrived;
    return answer(index);
  });
}

function plateOf(call: Seen): string {
  return call.body.vehicle.identifiers[0]?.value ?? "";
}

const refusal = () =>
  problemResponse(409, "SLOT_UNAVAILABLE", {
    reason: "taken",
    alternatives: [{ localStart: `${BOOKING_DATE}T10:00`, capacity: 1 }],
  });

test("race sends n distinct keys and cars", async () => {
  const seen: Seen[] = [];
  server.use(recordingHandler(seen, refusal, 10));

  await runRace({ n: 10, template });

  expect(seen).toHaveLength(10);
  expect(new Set(seen.map((call) => call.key)).size).toBe(10);
  expect(new Set(seen.map(plateOf)).size).toBe(10);
  const run =
    /^RACE([0-9A-F]+)-/.exec(plateOf(seen[0] ?? { key: null, body: template }))?.[1] ?? "";
  expect(run).not.toBe("");
  const indexes: string[] = [];
  for (const call of seen) {
    expect(call.body.vehicle.identifiers).toHaveLength(1);
    expect(call.body.vehicle.identifiers[0]?.type).toBe("plate");
    const index = new RegExp(`^RACE${run}-(\\d+)$`).exec(plateOf(call))?.[1] ?? "";
    indexes.push(index);
    expect(call.body.contact).toEqual({
      name: `Race ${index}`,
      email: `race-${run.toLowerCase()}-${index}@example.test`,
    });
    expect(call.body.alternatives).toEqual({ count: 3, withinDays: 7 });
    expect(CreateAppointmentRequest.safeParse(call.body).success).toBe(true);
    expect(call.body).toMatchObject({
      dealershipId: template.dealershipId,
      serviceTypeId: template.serviceTypeId,
      localStart: template.localStart,
    });
  }
  expect(new Set(indexes)).toEqual(new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]));
  expect(inspectorStore.getSnapshot()).toHaveLength(10);
});

test("race result counts outcomes", async () => {
  const seen: Seen[] = [];
  server.use(
    recordingHandler(seen, (index) =>
      index === 0
        ? HttpResponse.json(appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`), {
            status: 201,
            headers: { "x-request-id": "req-created" },
          })
        : refusal(),
    ),
  );

  const result = await runRace({ n: 10, template });

  expect(result).toMatchObject({ created: 1, refused: 9, busy: 0, other: 0 });
  expect(result.entries).toHaveLength(10);
  expect(result.entries).toContain("req-created");
  expect(result.refusals).toHaveLength(9);
  expect(result.refusals[0]).toMatchObject({
    reason: "taken",
    alternatives: [{ localStart: `${BOOKING_DATE}T10:00`, capacity: 1 }],
  });
});

test("race counts busy and other answers apart", async () => {
  const seen: Seen[] = [];
  server.use(
    recordingHandler(seen, (index) => {
      if (index === 0) return problemResponse(503, "RESOURCE_BUSY");
      if (index === 1) return problemResponse(409, "VEHICLE_AMBIGUOUS");
      if (index === 2) return HttpResponse.error();
      return problemResponse(409, "SLOT_UNAVAILABLE", { reason: "taken", alternatives: [] });
    }),
  );

  const result = await runRace({ n: 4, template });

  expect(result).toMatchObject({ created: 0, refused: 1, busy: 1, other: 2 });
  expect(result.refusals).toEqual([
    { requestId: "req-SLOT_UNAVAILABLE", reason: "taken", alternatives: [] },
  ]);
});

test("race refuses n outside 2 to 20", async () => {
  await expect(runRace({ n: 1, template })).rejects.toThrow(RangeError);
  await expect(runRace({ n: 21, template })).rejects.toThrow(RangeError);
  await expect(runRace({ n: 2.5, template })).rejects.toThrow(RangeError);
});
