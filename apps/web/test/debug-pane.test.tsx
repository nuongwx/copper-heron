import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import {
  ALIGNMENT,
  appointmentAt,
  BOOKING_DATE,
  createFakeApi,
  fillValidBooking,
  installScrollSpy,
  problemResponse,
  referenceHandlers,
  renderApp,
  RIVERSIDE,
  traceHeaders,
  waitForIdle,
  type FakeApi,
} from "./booking-fixtures.js";

const SIX_CONNECTIONS =
  "Browsers open at most 6 connections to one host over HTTP/1.1, so some of these requests wait in the browser before reaching the server. The race script sends them all at once.";

const server = setupServer();
let api: FakeApi = createFakeApi();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
beforeEach(() => {
  api = createFakeApi();
  installScrollSpy();
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
  inspectorStore.clear();
});
afterAll(() => {
  server.close();
});

function debugPane(): HTMLElement {
  return screen.getByRole("region", { name: "Debug" });
}

function inspectorRows(): HTMLElement[] {
  return within(within(debugPane()).getByRole("list", { name: "Requests" })).queryAllByRole(
    "listitem",
  );
}

function raceAnswers(created: number) {
  let arrived = 0;
  return http.post("/api/appointments", ({ request }) => {
    arrived += 1;
    api.bookings.push({
      key: request.headers.get("idempotency-key"),
      staff: request.headers.get("x-dev-staff-id"),
      body: null,
    });
    if (arrived <= created) {
      return HttpResponse.json(appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`), {
        status: 201,
        headers: traceHeaders(100 + arrived),
      });
    }
    return problemResponse(409, "SLOT_UNAVAILABLE", {
      reason: "taken",
      alternatives:
        arrived === created + 1 ? [] : [{ localStart: `${BOOKING_DATE}T10:00`, capacity: 2 }],
    });
  });
}

test("pane shows request id and server timing for each call", async () => {
  server.use(...referenceHandlers(api, { traced: true }));
  renderApp();
  await fillValidBooking();
  await waitForIdle();

  await waitFor(() => {
    const entries = inspectorStore.getSnapshot();
    const paths = entries.map((entry) => entry.path);
    expect(paths).toContain(
      `/api/appointments?${new URLSearchParams({ dealershipId: RIVERSIDE.id, date: BOOKING_DATE }).toString()}`,
    );
    expect(paths).toContain(
      `/api/dealerships/${RIVERSIDE.id}/availability?${new URLSearchParams({ serviceTypeId: ALIGNMENT.id, date: BOOKING_DATE }).toString()}`,
    );
    const rows = inspectorRows();
    expect(rows).toHaveLength(entries.length);
    const newestFirst = [...entries].reverse();
    newestFirst.forEach((entry, index) => {
      const row = within(rows[index] ?? document.body);
      expect(entry.requestId).not.toBeNull();
      expect(row.getByText(entry.requestId ?? "")).toBeTruthy();
      expect(
        row.getByRole("button", { name: `Copy request ID ${entry.requestId ?? ""}` }),
      ).toBeTruthy();
      expect(row.getByText(entry.path)).toBeTruthy();
      const db = entry.serverTiming.find((metric) => metric.name === "db");
      const lock = entry.serverTiming.find((metric) => metric.name === "lock");
      expect(row.getByText(`db ${String(db?.durMs)} ms`)).toBeTruthy();
      expect(row.getByText(`lock ${String(lock?.durMs)} ms`)).toBeTruthy();
    });
  });
});

test("pane shows the 6-connection note", async () => {
  server.use(...referenceHandlers(api));
  renderApp();
  expect(await within(debugPane()).findByText(SIX_CONNECTIONS)).toBeTruthy();
});

test("inspector shows the error body and clears", async () => {
  server.use(
    ...referenceHandlers(api),
    http.post("/api/appointments", () => problemResponse(422, "OFF_GRID")),
  );
  renderApp();
  await fillValidBooking();
  fireEvent.click(screen.getByRole("button", { name: "Book" }));

  const postRow = await waitFor(() => {
    const found = inspectorRows().find((row) => within(row).queryByText("POST") !== null);
    if (found === undefined) throw new Error("no POST row yet");
    return within(found);
  });
  expect(postRow.getByText("/api/appointments")).toBeTruthy();
  expect(postRow.getByText("422")).toBeTruthy();
  fireEvent.click(postRow.getByText("Error body"));
  const json = postRow.getByText(/"code": "OFF_GRID"/);
  expect(JSON.parse(json.textContent)).toMatchObject({ code: "OFF_GRID", status: 422 });
  const scrollable = postRow.getByRole("group", { name: "Error body of POST /api/appointments" });
  expect(scrollable).toBe(json);
  expect(scrollable.tabIndex).toBe(0);

  fireEvent.click(within(debugPane()).getByRole("button", { name: "Clear" }));
  expect(inspectorRows()).toHaveLength(0);
  expect(inspectorStore.getSnapshot()).toHaveLength(0);
});

test("inspector shows the problem body when its code is outside the contract", async () => {
  server.use(
    ...referenceHandlers(api),
    http.post("/api/appointments", () => problemResponse(409, "SLOT_HELD_ELSEWHERE")),
  );
  renderApp();
  await fillValidBooking();
  fireEvent.click(screen.getByRole("button", { name: "Book" }));

  expect(
    await within(screen.getByRole("region", { name: "New booking" })).findByText(
      "Unexpected answer from the server (409).",
    ),
  ).toBeTruthy();
  const postRow = await waitFor(() => {
    const found = inspectorRows().find((row) => within(row).queryByText("POST") !== null);
    if (found === undefined) throw new Error("no POST row yet");
    return within(found);
  });
  fireEvent.click(postRow.getByText("Error body"));
  const json = postRow.getByText(/"code": "SLOT_HELD_ELSEWHERE"/);
  expect(JSON.parse(json.textContent)).toMatchObject({ code: "SLOT_HELD_ELSEWHERE", status: 409 });
  const posted = inspectorStore.getSnapshot().find((entry) => entry.method === "POST");
  expect(posted?.problem).toBeNull();
});

test("race panel shows capacity, counts, pass mark and refused alternatives", async () => {
  server.use(...referenceHandlers(api), raceAnswers(1));
  renderApp();
  await fillValidBooking("09:30");
  const pane = within(debugPane());
  expect(await pane.findByText(/Riverside · Wheel alignment · 2027-07-14 09:30/)).toBeTruthy();
  await waitForIdle();
  expect(pane.getByLabelText<HTMLInputElement>("Number of requests").value).toBe("10");
  const recordedBefore = inspectorStore.getSnapshot().length;

  fireEvent.click(pane.getByRole("button", { name: "Run race" }));

  const summary = await pane.findByRole("group", { name: "Race result" });
  const result = within(summary);
  for (const [term, value] of [
    ["Capacity at 09:30", "1"],
    ["created", "1"],
    ["refused", "9"],
    ["busy", "0"],
    ["other", "0"],
  ] as const) {
    expect(result.getByRole("definition", { name: term }).textContent).toBe(value);
  }
  expect(result.getByText("Pass: created equals capacity.")).toBeTruthy();
  const order = inspectorStore.getSnapshot().map((entry) => `${entry.method} ${entry.path}`);
  const firstPost = order.indexOf("POST /api/appointments");
  expect(order.slice(firstPost, firstPost + 10)).toEqual(
    Array.from({ length: 10 }, () => "POST /api/appointments"),
  );
  expect(order.slice(recordedBefore, firstPost)).toEqual([
    `GET /api/dealerships/${RIVERSIDE.id}/availability?${new URLSearchParams({ serviceTypeId: ALIGNMENT.id, date: BOOKING_DATE }).toString()}`,
  ]);
  expect(new Set(api.bookings.map((call) => call.key)).size).toBe(10);

  const refused = within(result.getByRole("list", { name: "Refused requests" })).getAllByRole(
    "listitem",
  );
  expect(refused).toHaveLength(9);
  expect(result.getByRole("list", { name: "Refused requests" }).tabIndex).toBe(0);
  expect(refused.filter((row) => row.textContent.includes("no alternatives"))).toHaveLength(1);
  expect(refused.filter((row) => row.textContent.includes("10:00"))).toHaveLength(8);
});

test("race panel shows no pass mark when created differs from capacity", async () => {
  server.use(...referenceHandlers(api), raceAnswers(2));
  renderApp();
  await fillValidBooking("09:30");
  const pane = within(debugPane());
  fireEvent.change(await pane.findByLabelText("Number of requests"), { target: { value: "4" } });
  fireEvent.click(pane.getByRole("button", { name: "Run race" }));

  const result = within(await pane.findByRole("group", { name: "Race result" }));
  expect(result.getByRole("definition", { name: "created" }).textContent).toBe("2");
  expect(result.getByRole("definition", { name: "refused" }).textContent).toBe("2");
  expect(result.queryByText("Pass: created equals capacity.")).toBeNull();
  expect(result.getByText("Not a pass: created 2, capacity 1.")).toBeTruthy();
});
