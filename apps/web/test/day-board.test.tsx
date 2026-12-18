import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import {
  appointmentAt,
  BAYS,
  BOOKING_DATE,
  createFakeApi,
  expectInlineError,
  expectNoInlineError,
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

function cellAt(time: string, column: string): HTMLTableCellElement {
  const table = within(board()).getByRole("table");
  const columnIndex = within(table)
    .getAllByRole("columnheader")
    .map((header) => header.textContent)
    .indexOf(column);
  const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>("tbody tr"));
  const grid: (HTMLTableCellElement | undefined)[][] = rows.map(() => []);
  rows.forEach((row, rowIndex) => {
    let columnAt = 0;
    for (const cell of Array.from(row.cells)) {
      while (grid[rowIndex][columnAt] !== undefined) columnAt += 1;
      for (let spanned = 0; spanned < cell.rowSpan; spanned += 1) {
        const covered = grid.at(rowIndex + spanned);
        if (covered !== undefined) covered[columnAt] = cell;
      }
      columnAt += 1;
    }
  });
  const rowIndex = rows.findIndex((row) => row.cells.item(0)?.textContent === time);
  const cell = rowIndex === -1 ? undefined : grid[rowIndex][columnIndex];
  if (cell === undefined) throw new Error(`no cell at ${time} ${column}`);
  return cell;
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
  vi.setSystemTime(new Date(2027, 6, 13, 19, 30));
  expect(new Date().toISOString()).toBe("2027-07-13T23:30:00.000Z");
  expect(new Date().getDate()).toBe(13);

  renderApp();

  await waitFor(() => {
    expect(api.boardDates).toContain("2027-07-14");
  });
  expect(api.boardDates).not.toContain("2027-07-13");
  expect(inputByLabel("Date").value).toBe("2027-07-14");
  expect(await within(board()).findByText(/2027-07-14/)).toBeTruthy();
});

test("the board date is typed as YYYY-MM-DD and an invalid entry is marked without loading", async () => {
  renderApp();
  await openBoardOn(BOOKING_DATE);
  const boardDate = inputByLabel("Board date");
  expect(boardDate.type).toBe("text");
  expect(boardDate.placeholder).toBe("YYYY-MM-DD");
  const boardGetsBefore = api.boardDates.length;

  fireEvent.change(boardDate, { target: { value: "07/15/2027" } });
  fireEvent.blur(boardDate);

  expectInlineError(boardDate, "YYYY-MM-DD");
  await delay(20);
  expect(api.boardDates.length).toBe(boardGetsBefore);

  fireEvent.change(boardDate, { target: { value: "2027-07-15" } });

  expectNoInlineError(boardDate);
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe("2027-07-15");
  });
});

test("default date is computed once per dealership selection", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-07-13T22:59:30Z"));
  renderApp();
  await screen.findByRole("option", { name: "Wheel alignment" });
  expect(inputByLabel("Date").value).toBe("2027-07-13");

  vi.setSystemTime(new Date("2027-07-13T23:00:30Z"));
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "09:30" } });

  expect(inputByLabel("Date").value).toBe("2027-07-13");
  expect(inputByLabel("Board date").value).toBe("2027-07-13");

  fireEvent.change(screen.getByLabelText("Dealership"), { target: { value: HILLTOP.id } });

  expect(inputByLabel("Date").value).toBe("2027-07-14");
});

test("renders dealership-local times regardless of browser zone", async () => {
  const appointment = appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`);
  expect(appointment.startsAt).toBe("2027-07-14T08:30:00Z");
  expect(new Date(appointment.startsAt).getHours()).toBe(15);
  api.appointments.push(appointment);

  renderApp();
  await openBoardOn(BOOKING_DATE);

  const card = await within(board()).findByRole("article");
  expect(within(card).getByText("09:30–10:15")).toBeTruthy();
  expect(within(card).getByText("Wheel alignment")).toBeTruthy();
  expect(within(card).getByText("confirmed")).toBeTruthy();
  expect(within(board()).queryByText(/08:30|15:30/)).toBeNull();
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
  ).toEqual(["09:30", "09:45", "10:00", "10:15", "10:30", "10:45", "11:00", "11:15"]);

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

  fireEvent.change(boardDate, { target: { value: "2027-07-15" } });
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe("2027-07-15");
  });
  expect(await within(board()).findByText(/2027-07-15/)).toBeTruthy();

  fireEvent.change(boardDealership, { target: { value: HILLTOP.id } });
  await waitFor(() => {
    expect(api.boardDealerships.at(-1)).toBe(HILLTOP.id);
  });
  expect(api.boardDates.at(-1)).toBe("2027-07-15");

  expect(inputByLabel("Date").value).toBe(BOOKING_DATE);
  expect(inputByLabel("Date").disabled).toBe(true);
  expect(screen.getByLabelText("Dealership")).toHaveProperty("value", RIVERSIDE.id);
  expect(screen.getByLabelText("Dealership")).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", true);

  fireEvent.click(screen.getByRole("button", { name: "New booking" }));
  fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2027-07-16" } });
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe("2027-07-16");
  });
  expect(api.boardDealerships.at(-1)).toBe(RIVERSIDE.id);
  expect(inputByLabel("Board date").value).toBe("2027-07-16");
});

test("a busy bay reads as busy in every row it occupies", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T09:00`, `${BOOKING_DATE}T10:00`),
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`, {
      id: "a0000000-0000-4000-8000-000000000002",
      bay: BAYS[1],
      technician: TECHNICIANS[1],
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await within(board()).findAllByRole("article");

  expect(
    within(board())
      .getAllByRole("rowheader")
      .map((header) => header.textContent),
  ).toEqual(["09:00", "09:15", "09:30", "09:45", "10:00"]);
  for (const time of ["09:00", "09:15", "09:30", "09:45"]) {
    expect(within(cellAt(time, "Alignment 1")).getByText("09:00–10:00")).toBeTruthy();
  }
  expect(within(cellAt("10:00", "Alignment 1")).queryByRole("article")).toBeNull();
  for (const time of ["09:00", "09:15"]) {
    expect(within(cellAt(time, "Lift 1")).queryByRole("article")).toBeNull();
  }
  for (const time of ["09:30", "09:45", "10:00"]) {
    expect(within(cellAt(time, "Lift 1")).getByText("09:30–10:15")).toBeTruthy();
  }
});

test("an empty day shows the day's free-start range", async () => {
  renderApp();
  await openBoardOn(BOOKING_DATE);

  expect(await within(board()).findByText("No appointments on this day.")).toBeTruthy();
  await waitFor(() => {
    expect(
      within(board())
        .getAllByRole("rowheader")
        .map((header) => header.textContent),
    ).toEqual(["09:30", "09:45", "10:00"]);
  });
  expect(within(board()).queryByRole("article")).toBeNull();
});

test("cancel moves focus to the reason, and Keep or a finished cancel moves it back", async () => {
  const appointment = appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`);
  api.appointments.push(appointment);
  server.use(
    http.post("/api/appointments/:id/cancel", () => {
      const cancelled = { ...appointment, status: "cancelled" as const };
      api.appointments = [cancelled];
      return HttpResponse.json(cancelled);
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  const card = await within(board()).findByRole("article");

  fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(within(card).getByLabelText("Reason for cancelling"));

  fireEvent.click(within(card).getByRole("button", { name: "Keep" }));
  expect(document.activeElement).toBe(within(card).getByRole("button", { name: "Cancel" }));

  fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
  fireEvent.change(within(card).getByLabelText("Reason for cancelling"), {
    target: { value: "Customer called" },
  });
  fireEvent.click(within(card).getByRole("button", { name: "Confirm cancel" }));

  await waitFor(() => {
    expect(within(board()).getByText("cancelled")).toBeTruthy();
  });
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Day board" }));
});
