import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import {
  appointmentAt,
  BOOKING_DATE,
  createFakeApi,
  fillValidBooking,
  HILLTOP,
  inputByLabel,
  installScrollSpy,
  OIL,
  referenceHandlers,
  renderApp,
  RIVERSIDE,
  TECHNICIANS,
  type FakeApi,
} from "./booking-fixtures.js";

process.env.TZ = "Asia/Ho_Chi_Minh";

const server = setupServer();
let api: FakeApi = createFakeApi();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
beforeEach(() => {
  api = createFakeApi();
  server.use(...referenceHandlers(api));
  installScrollSpy();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  process.env.TZ = "Asia/Ho_Chi_Minh";
  server.resetHandlers();
  inspectorStore.clear();
});
afterAll(() => {
  server.close();
});

function board(): HTMLElement {
  return screen.getByRole("region", { name: "Day board" });
}

async function openBoardOn(date: string): Promise<void> {
  await screen.findByRole("option", { name: "Wheel alignment" });
  fireEvent.change(screen.getByLabelText("Date"), { target: { value: date } });
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe(date);
  });
}

test("default date is today in the dealership zone", async () => {
  process.env.TZ = "America/New_York";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2027, 0, 13, 20, 0));
  expect(new Date().toISOString()).toBe("2027-01-14T01:00:00.000Z");
  expect(new Date().getDate()).toBe(13);

  renderApp();

  await waitFor(() => {
    expect(api.boardDates).toContain("2027-01-14");
  });
  expect(api.boardDates).not.toContain("2027-01-13");
  expect(inputByLabel("Date").value).toBe("2027-01-14");
  expect(await within(board()).findByText(/2027-01-14/)).toBeTruthy();
});

test("renders dealership-local times regardless of browser zone", async () => {
  expect(new Date("2027-01-14T09:30:00Z").getHours()).toBe(16);
  api.appointments.push(appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`));

  renderApp();
  await openBoardOn(BOOKING_DATE);

  const card = await within(board()).findByRole("article");
  expect(within(card).getByText("09:30–10:15")).toBeTruthy();
  expect(within(card).getByText("Wheel alignment")).toBeTruthy();
  expect(within(card).getByText("confirmed")).toBeTruthy();
  expect(within(board()).queryByText(/16:30/)).toBeNull();
});

test("columns per bay and per technician toggle", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`),
    appointmentAt(`${BOOKING_DATE}T11:00`, `${BOOKING_DATE}T11:30`, {
      id: "a0000000-0000-4000-8000-000000000002",
      serviceTypeId: OIL.id,
      technician: TECHNICIANS[1],
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await within(board()).findAllByRole("article");

  const headers = () =>
    within(board())
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
  expect(headers()).toEqual(["Time", "Alignment 1", "Lift 1"]);
  expect(
    within(board())
      .getAllByRole("rowheader")
      .map((h) => h.textContent),
  ).toEqual(["09:30", "11:00"]);

  fireEvent.click(within(board()).getByLabelText("Technicians"));

  expect(headers()).toEqual(["Time", "Ana", "Ben"]);
  const rows = within(board()).getAllByRole("row");
  const elevenOclock = rows.find((row) => within(row).queryByText("11:00") !== null);
  if (elevenOclock === undefined) throw new Error("no 11:00 row");
  const cells = within(elevenOclock).getAllByRole("cell");
  expect(within(cells[1]).getByText("Oil change")).toBeTruthy();
  expect(cells[0].textContent).toBe("");
});

test("cancel asks for a reason and refreshes the board", async () => {
  const appointment = appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`);
  api.appointments.push(appointment);
  server.use(
    http.post("/api/appointments/:id/cancel", async ({ request, params }) => {
      const body: unknown = await request.json();
      api.cancels.push({ id: String(params.id), body });
      const cancelled = { ...appointment, status: "cancelled" as const };
      api.appointments = [cancelled];
      return HttpResponse.json(cancelled);
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  const card = await within(board()).findByRole("article");

  fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
  const reason = within(card).getByLabelText("Reason for cancelling");
  fireEvent.click(within(card).getByRole("button", { name: "Confirm cancel" }));
  expect(api.cancels).toHaveLength(0);
  expect(within(card).getByText("Enter a reason.")).toBeTruthy();

  const boardGetsBefore = api.boardDates.length;
  fireEvent.change(reason, { target: { value: "Customer called" } });
  fireEvent.click(within(card).getByRole("button", { name: "Confirm cancel" }));

  await waitFor(() => {
    expect(within(board()).getByText("cancelled")).toBeTruthy();
  });
  expect(api.cancels).toEqual([{ id: appointment.id, body: { reason: "Customer called" } }]);
  expect(api.boardDates.length).toBeGreaterThan(boardGetsBefore);
  expect(within(board()).queryByRole("button", { name: "Cancel" })).toBeNull();
});

test("board day and dealership stay changeable while the form is closed after a booking", async () => {
  server.use(
    http.post("/api/appointments", () => {
      const made = appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`);
      api.appointments.push(made);
      return HttpResponse.json(made, { status: 201 });
    }),
  );
  renderApp();
  await fillValidBooking();
  fireEvent.click(screen.getByRole("button", { name: "Book" }));
  await screen.findByRole("group", { name: "Booking made" });
  expect(inputByLabel("Date").disabled).toBe(true);

  const boardDate = inputByLabel("Board date");
  const boardDealership = screen.getByLabelText("Board dealership");
  expect(boardDate.disabled).toBe(false);
  expect(boardDealership).toHaveProperty("disabled", false);
  expect(boardDate.value).toBe(BOOKING_DATE);

  fireEvent.change(boardDate, { target: { value: "2027-01-15" } });
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe("2027-01-15");
  });
  expect(await within(board()).findByText(/2027-01-15/)).toBeTruthy();

  fireEvent.change(boardDealership, { target: { value: HILLTOP.id } });
  await waitFor(() => {
    expect(api.boardDealerships.at(-1)).toBe(HILLTOP.id);
  });
  expect(api.boardDates.at(-1)).toBe("2027-01-15");

  expect(inputByLabel("Date").value).toBe(BOOKING_DATE);
  expect(inputByLabel("Date").disabled).toBe(true);
  expect(screen.getByLabelText("Dealership")).toHaveProperty("value", RIVERSIDE.id);
  expect(screen.getByLabelText("Dealership")).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", true);

  fireEvent.click(screen.getByRole("button", { name: "New booking" }));
  fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2027-01-16" } });
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe("2027-01-16");
  });
  expect(api.boardDealerships.at(-1)).toBe(RIVERSIDE.id);
  expect(inputByLabel("Board date").value).toBe("2027-01-16");
});
