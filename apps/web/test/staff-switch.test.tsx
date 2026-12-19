import type { DayBoard, Dealership } from "@app/contract";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import { SEEDED_STAFF } from "../src/staff/seeded-staff.js";
import { staffStore } from "../src/staff/staff-store.js";
import {
  ALIGNMENT,
  BAYS,
  DISTRICT_7,
  HILLTOP,
  installScrollSpy,
  OIL,
  problemResponse,
  renderApp,
  RIVERSIDE,
  TECHNICIANS,
  waitForIdle,
} from "./booking-fixtures.js";

const [RILEY, SAM, LINH] = SEEDED_STAFF;

const VISIBLE: Record<string, readonly Dealership[]> = {
  [RILEY.id]: [RIVERSIDE, HILLTOP],
  [SAM.id]: [RIVERSIDE],
  [LINH.id]: [DISTRICT_7],
};

interface SeenRequest {
  staff: string;
  url: string;
}

const server = setupServer();
let seen: SeenRequest[] = [];

function staffOf(request: Request): string {
  const staff = request.headers.get("x-dev-staff-id") ?? "";
  seen.push({ staff, url: new URL(request.url).pathname + new URL(request.url).search });
  return staff;
}

function sees(staff: string, dealershipId: string | null): boolean {
  return (VISIBLE[staff] ?? []).some((dealership) => dealership.id === dealershipId);
}

const staffScopedHandlers = [
  http.get("/api/dealerships", ({ request }) => HttpResponse.json(VISIBLE[staffOf(request)] ?? [])),
  http.get("/api/dealerships/:id/service-types", ({ request, params }) =>
    sees(staffOf(request), String(params.id))
      ? HttpResponse.json([OIL, ALIGNMENT])
      : problemResponse(404, "NOT_FOUND"),
  ),
  http.get("/api/dealerships/:id/availability", ({ request, params }) => {
    if (!sees(staffOf(request), String(params.id))) return problemResponse(404, "NOT_FOUND");
    const search = new URL(request.url).searchParams;
    return HttpResponse.json({
      dealershipId: String(params.id),
      serviceTypeId: search.get("serviceTypeId"),
      date: search.get("date"),
      timeZone: "Europe/London",
      starts: [{ localTime: "09:30", capacity: 1 }],
    });
  }),
  http.get("/api/appointments", ({ request }) => {
    const search = new URL(request.url).searchParams;
    const dealershipId = search.get("dealershipId");
    if (!sees(staffOf(request), dealershipId)) return problemResponse(404, "NOT_FOUND");
    const board: DayBoard = {
      dealershipId: dealershipId ?? "",
      date: search.get("date") ?? "",
      timeZone: "Europe/London",
      bays: BAYS,
      technicians: TECHNICIANS,
      appointments: [],
    };
    return HttpResponse.json(board);
  }),
];

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
beforeEach(() => {
  seen = [];
  server.use(...staffScopedHandlers);
  installScrollSpy();
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
  inspectorStore.clear();
  staffStore.select(RILEY.id);
});
afterAll(() => {
  server.close();
});

function dealershipPicker(): HTMLSelectElement {
  const picker = screen.getByLabelText("Dealership");
  if (!(picker instanceof HTMLSelectElement)) throw new Error("dealership picker is not a select");
  return picker;
}

function mentionsAny(url: string, dealerships: readonly Dealership[]): boolean {
  return dealerships.some((dealership) => url.includes(dealership.id));
}

test("a staff switch sends nothing for a dealership the new staff member cannot see", async () => {
  renderApp();
  await screen.findAllByRole("option", { name: "Hilltop" });
  fireEvent.change(dealershipPicker(), { target: { value: HILLTOP.id } });
  await waitFor(() => {
    expect(seen.some((request) => request.url.includes(`dealershipId=${HILLTOP.id}`))).toBe(true);
  });
  await waitForIdle();
  seen = [];
  inspectorStore.clear();

  fireEvent.change(screen.getByLabelText("Acting as"), { target: { value: LINH.id } });

  await waitFor(() => {
    expect(dealershipPicker().value).toBe(DISTRICT_7.id);
  });
  await waitFor(() => {
    expect(seen.some((request) => request.url.includes(`dealershipId=${DISTRICT_7.id}`))).toBe(
      true,
    );
  });
  await waitForIdle();
  const asLinh = seen.filter((request) => request.staff === LINH.id);
  expect(asLinh.at(0)?.url).toBe("/api/dealerships");
  expect(asLinh.filter((request) => request.url === "/api/dealerships")).toHaveLength(1);
  expect(asLinh.filter((request) => mentionsAny(request.url, [RIVERSIDE, HILLTOP]))).toEqual([]);
  expect(inspectorStore.getSnapshot().filter((entry) => entry.status !== 200)).toEqual([]);
});

test("a staff switch that keeps the dealership reloads its data as the new staff member", async () => {
  renderApp();
  await screen.findByRole("option", { name: "Wheel alignment" });
  await waitForIdle();
  seen = [];

  fireEvent.change(screen.getByLabelText("Acting as"), { target: { value: SAM.id } });

  await waitFor(() => {
    expect(
      seen.some(
        (request) =>
          request.staff === SAM.id && request.url.includes(`dealershipId=${RIVERSIDE.id}`),
      ),
    ).toBe(true);
  });
  await waitForIdle();
  expect(dealershipPicker().value).toBe(RIVERSIDE.id);
  expect(inspectorStore.getSnapshot().filter((entry) => entry.status !== 200)).toEqual([]);
});
