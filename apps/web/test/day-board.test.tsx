import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import { clockAt, minutesOf } from "../src/time/local-values.js";
import {
  appointmentAt,
  BAYS,
  ALIGNMENT,
  BOOKING_DATE,
  createFakeApi,
  expectInlineError,
  expectNoInlineError,
  fillValidBooking,
  HILLTOP,
  inputByLabel,
  installScrollSpy,
  OIL,
  problemResponse,
  referenceHandlers,
  renderApp,
  RIVERSIDE,
  TECHNICIANS,
  type FakeApi,
} from "./booking-fixtures.js";

process.env.TZ = "Asia/Ho_Chi_Minh";

const OTHER_ID = "a0000000-0000-4000-8000-000000000002";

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

function rowHeaders(): string[] {
  return within(board())
    .getAllByRole("rowheader")
    .map((header) => header.textContent);
}

function boardStatus(): HTMLElement {
  return within(board()).getByRole("status");
}

function cardCell(name: string): HTMLTableCellElement {
  const cell = within(board()).getByRole("article", { name }).closest("td");
  if (cell === null) throw new Error(`${name} is not in a cell`);
  return cell;
}

function cancelledLine(count: number): HTMLElement {
  return within(board()).getByText(`Cancelled (${String(count)})`);
}

function isCancelledListOpen(): boolean {
  const details = board().querySelector("details");
  if (details === null) throw new Error("no cancelled line");
  return details.open;
}

function entryTexts(): (string | null)[][] {
  return within(board())
    .getAllByRole("listitem", { hidden: true })
    .map((entry) => Array.from(entry.children).map((part) => part.textContent));
}

async function waitForToggle(): Promise<void> {
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

function rowTimeOf(cell: HTMLTableCellElement): string | null {
  return cell.closest("tr")?.cells.item(0)?.textContent ?? null;
}

function freeStartsBetween(first: string, last: string, slotMinutes = 15): string[] {
  const starts: string[] = [];
  for (let minute = minutesOf(first); minute <= minutesOf(last); minute += slotMinutes) {
    starts.push(clockAt(minute));
  }
  return starts;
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
    expect(entryTexts()).toEqual([
      ["09:30–10:15", "Wheel alignment", "Alignment 1 · Ana", "cancelled"],
    ]);
  });
  expect(within(board()).queryByRole("article")).toBeNull();
  expect(boardStatus().textContent).toBe("Cancelled 09:30–10:15 Wheel alignment.");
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

  await waitFor(() => {
    expect(rowHeaders()).toEqual(["09:00", "09:15", "09:30", "09:45", "10:00", "10:15", "10:30"]);
  });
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

test("an empty day draws from the earliest free start to the latest free end", async () => {
  renderApp();
  await openBoardOn(BOOKING_DATE);

  expect(await within(board()).findByText("No appointments on this day.")).toBeTruthy();
  await waitFor(() => {
    expect(rowHeaders()).toEqual(["09:30", "09:45", "10:00", "10:15", "10:30"]);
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
    expect(entryTexts()).toEqual([
      ["09:30–10:15", "Wheel alignment", "Alignment 1 · Ana", "cancelled"],
    ]);
  });
  expect(within(board()).queryByRole("article")).toBeNull();
  expect(boardStatus().textContent).toBe("Cancelled 09:30–10:15 Wheel alignment.");
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Day board" }));
});

test("a cancelled booking leaves the grid for the list and never widens its column", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`, { status: "cancelled" }),
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`, { id: OTHER_ID }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await within(board()).findAllByText("09:30–10:15");

  for (const view of ["Bays", "Technicians"]) {
    fireEvent.click(within(board()).getByLabelText(view));
    const table = within(board()).getByRole("table");
    expect(within(table).getAllByRole("article")).toHaveLength(1);
    expect(within(table).getByText("confirmed")).toBeTruthy();
    expect(within(table).queryByText("cancelled")).toBeNull();
    expect(table.querySelectorAll("[colspan]")).toHaveLength(0);
    expect(table.querySelectorAll("thead th")).toHaveLength(3);
    expect(entryTexts()).toEqual([
      ["09:30–10:15", "Wheel alignment", "Alignment 1 · Ana", "cancelled"],
    ]);
  }
});

test("cancelled bookings sit behind one closed line above the grid, in time order", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`, { status: "cancelled" }),
    appointmentAt(`${BOOKING_DATE}T11:00`, `${BOOKING_DATE}T11:30`, {
      id: OTHER_ID,
      status: "cancelled",
      serviceTypeId: OIL.id,
      bay: BAYS[1],
      technician: TECHNICIANS[1],
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);

  await within(board()).findByText("Cancelled (2)");
  const line = cancelledLine(2);
  expect(line.tagName).toBe("SUMMARY");
  expect(isCancelledListOpen()).toBe(false);
  const table = within(board()).getByRole("table");
  expect(line.compareDocumentPosition(table)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

  fireEvent.click(line);

  expect(isCancelledListOpen()).toBe(true);
  expect(within(board()).getByRole("list", { name: "Cancelled (2)" })).toBeTruthy();
  expect(entryTexts()).toEqual([
    ["09:30–10:15", "Wheel alignment", "Alignment 1 · Ana", "cancelled"],
    ["11:00–11:30", "Oil change", "Lift 1 · Ben", "cancelled"],
  ]);
  expect(within(board()).queryByRole("article")).toBeNull();
});

test("a day without a cancelled booking has no cancelled line", async () => {
  api.appointments.push(
    ...(["confirmed", "arrived", "completed"] as const).map((status, index) =>
      appointmentAt(
        `${BOOKING_DATE}T1${String(index)}:00`,
        `${BOOKING_DATE}T1${String(index)}:45`,
        {
          id: `a0000000-0000-4000-8000-00000000001${String(index)}`,
          status,
        },
      ),
    ),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);

  expect(await within(board()).findAllByRole("article")).toHaveLength(3);
  expect(board().querySelector("details")).toBeNull();
  expect(within(board()).queryByText(/^Cancelled/)).toBeNull();
});

async function cancelCard(name: string): Promise<void> {
  const card = await within(board()).findByRole("article", { name });
  fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
  fireEvent.change(within(card).getByLabelText("Reason for cancelling"), {
    target: { value: "Customer called" },
  });
  fireEvent.click(within(card).getByRole("button", { name: "Confirm cancel" }));
}

function answerCancelsById(): void {
  server.use(
    http.post("/api/appointments/:id/cancel", ({ params }) => {
      api.appointments = api.appointments.map((appointment) =>
        appointment.id === params.id
          ? { ...appointment, status: "cancelled" as const }
          : appointment,
      );
      return HttpResponse.json(
        api.appointments.find((appointment) => appointment.id === params.id),
      );
    }),
  );
}

test("the first cancellation of a day adds a closed line, and an opened list stays open after the next", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`),
    appointmentAt(`${BOOKING_DATE}T11:00`, `${BOOKING_DATE}T11:45`, { id: OTHER_ID }),
  );
  answerCancelsById();
  renderApp();
  await openBoardOn(BOOKING_DATE);

  await cancelCard("09:30–10:15 Wheel alignment");
  await within(board()).findByText("Cancelled (1)");
  expect(isCancelledListOpen()).toBe(false);
  expect(boardStatus().textContent).toBe("Cancelled 09:30–10:15 Wheel alignment.");
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Day board" }));

  fireEvent.click(cancelledLine(1));
  await waitForToggle();
  await cancelCard("11:00–11:45 Wheel alignment");
  await within(board()).findByText("Cancelled (2)");

  expect(isCancelledListOpen()).toBe(true);
  expect(entryTexts()).toHaveLength(2);
});

test("an opened list stays open across views, days, dealerships and a day that had no line", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`, { status: "cancelled" }),
    appointmentAt("2027-07-15T09:30", "2027-07-15T10:15", { id: OTHER_ID }),
  );
  answerCancelsById();
  renderApp();
  await openBoardOn(BOOKING_DATE);
  fireEvent.click(await within(board()).findByText("Cancelled (1)"));
  await waitForToggle();

  fireEvent.click(within(board()).getByLabelText("Technicians"));
  expect(isCancelledListOpen()).toBe(true);

  fireEvent.change(screen.getByLabelText("Board dealership"), { target: { value: HILLTOP.id } });
  await waitFor(() => {
    expect(api.boardDealerships.at(-1)).toBe(HILLTOP.id);
  });
  await within(board()).findByText("Cancelled (1)");
  expect(isCancelledListOpen()).toBe(true);

  fireEvent.change(inputByLabel("Board date"), { target: { value: "2027-07-15" } });
  await within(board()).findByRole("article");
  expect(board().querySelector("details")).toBeNull();
  await cancelCard("09:30–10:15 Wheel alignment");
  await within(board()).findByText("Cancelled (1)");
  expect(isCancelledListOpen()).toBe(true);

  fireEvent.click(cancelledLine(1));
  await waitForToggle();
  fireEvent.change(inputByLabel("Board date"), { target: { value: BOOKING_DATE } });
  await within(board()).findByText("Cancelled (1)");
  expect(isCancelledListOpen()).toBe(false);
});

test("a confirmed card keeps its status for a screen reader only, any other live status is shown", async () => {
  api.appointments.push(
    ...(["confirmed", "arrived", "completed"] as const).map((status, index) =>
      appointmentAt(
        `${BOOKING_DATE}T1${String(index)}:00`,
        `${BOOKING_DATE}T1${String(index)}:45`,
        {
          id: `a0000000-0000-4000-8000-00000000001${String(index)}`,
          status,
        },
      ),
    ),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await within(board()).findAllByRole("article");

  for (const [view, resource] of [
    ["Bays", "Ana"],
    ["Technicians", "Alignment 1"],
  ]) {
    fireEvent.click(within(board()).getByLabelText(view));
    const cards = within(board()).getAllByRole("article");
    expect(cards.map((card) => Array.from(card.children).map((part) => part.textContent))).toEqual([
      ["10:00–10:45", "Wheel alignment", resource, "confirmed", "Cancel"],
      ["11:00–11:45", "Wheel alignment", resource, "arrived"],
      ["12:00–12:45", "Wheel alignment", resource, "completed"],
    ]);
    const hidden = ["confirmed", "arrived", "completed"].map((status) =>
      within(board()).getByText(status).classList.contains("visually-hidden"),
    );
    expect(hidden).toEqual([true, false, false]);
  }
});

test("a cancelled booking does not stretch the hours the grid draws", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T07:00`, `${BOOKING_DATE}T07:45`, { status: "cancelled" }),
    appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`, { id: OTHER_ID }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await within(board()).findByText("07:00–07:45");

  await waitFor(() => {
    expect(rowHeaders()).toEqual(["09:30", "09:45", "10:00", "10:15", "10:30"]);
  });
});

test.each([
  ["share a row without overlapping", "10:07", "10:52", "10:52", "11:37", "10:00", 7],
  ["overlap", "10:00", "10:45", "10:15", "11:00", "10:00", 4],
  ["cover the same time", "10:00", "10:45", "10:00", "10:45", "10:00", 3],
])(
  "live bookings that %s are both shown in one cell of an unwidened column",
  async (_case, firstStart, firstEnd, secondStart, secondEnd, row, rowSpan) => {
    api.appointments.push(
      appointmentAt(`${BOOKING_DATE}T${firstStart}`, `${BOOKING_DATE}T${firstEnd}`),
      appointmentAt(`${BOOKING_DATE}T${secondStart}`, `${BOOKING_DATE}T${secondEnd}`, {
        id: OTHER_ID,
        serviceTypeId: OIL.id,
      }),
    );
    renderApp();
    await openBoardOn(BOOKING_DATE);
    await within(board()).findAllByRole("article");

    for (const view of ["Bays", "Technicians"]) {
      fireEvent.click(within(board()).getByLabelText(view));
      const first = cardCell(`${firstStart}–${firstEnd} Wheel alignment`);
      expect(cardCell(`${secondStart}–${secondEnd} Oil change`)).toBe(first);
      expect(
        within(first)
          .getAllByRole("article")
          .map((card) => card.getAttribute("aria-label")),
      ).toEqual([
        `${firstStart}–${firstEnd} Wheel alignment`,
        `${secondStart}–${secondEnd} Oil change`,
      ]);
      expect(rowTimeOf(first)).toBe(row);
      expect(first.rowSpan).toBe(rowSpan);
      expect(within(board()).getByRole("table").querySelectorAll("[colspan]")).toHaveLength(0);
    }
  },
);

test("cards in a shared cell follow their start times and share it by duration", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T10:52`, `${BOOKING_DATE}T12:22`, { id: OTHER_ID }),
    appointmentAt(`${BOOKING_DATE}T10:07`, `${BOOKING_DATE}T10:52`),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);

  const cards = await within(board()).findAllByRole("article");
  expect(cards.map((card) => [card.getAttribute("aria-label"), card.style.flexGrow])).toEqual([
    ["10:07–10:52 Wheel alignment", "45"],
    ["10:52–12:22 Wheel alignment", "90"],
  ]);
});

test("a booking that ends after midnight fills its column to the end of the day", async () => {
  api.appointments.push(appointmentAt(`${BOOKING_DATE}T23:15`, "2027-07-15T00:30"));
  renderApp();
  await openBoardOn(BOOKING_DATE);

  const card = await within(board()).findByRole("article");
  const cell = card.closest("td");
  if (cell === null) throw new Error("card outside a cell");
  expect(rowTimeOf(cell)).toBe("23:15");
  expect(cell.rowSpan).toBe(3);
  expect(card.style.flexGrow).toBe("45");
  expect(rowHeaders().at(-1)).toBe("23:45");
});

function pushRowSharingBookings(): void {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T10:07`, `${BOOKING_DATE}T10:52`),
    appointmentAt(`${BOOKING_DATE}T10:52`, `${BOOKING_DATE}T11:37`, { id: OTHER_ID }),
  );
}

function cancelFirstBooking(): void {
  api.appointments = api.appointments.map((appointment) =>
    appointment.id === OTHER_ID ? appointment : { ...appointment, status: "cancelled" as const },
  );
}

async function openCancelFormOf(name: string, reason: string): Promise<HTMLElement> {
  const card = await within(board()).findByRole("article", { name });
  fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
  const field = within(card).getByLabelText("Reason for cancelling");
  fireEvent.change(field, { target: { value: reason } });
  return card;
}

function reasonOfSecondCard(): HTMLElement {
  const card = within(board()).getByRole("article", { name: "10:52–11:37 Wheel alignment" });
  return within(card).getByLabelText("Reason for cancelling");
}

test("cancelling one card of a shared cell keeps the other card's open cancel form", async () => {
  pushRowSharingBookings();
  server.use(
    http.post("/api/appointments/:id/cancel", () => {
      cancelFirstBooking();
      return HttpResponse.json(api.appointments[0]);
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await openCancelFormOf("10:52–11:37 Wheel alignment", "Wrong car");
  const first = await openCancelFormOf("10:07–10:52 Wheel alignment", "Customer called");

  fireEvent.click(within(first).getByRole("button", { name: "Confirm cancel" }));

  await waitFor(() => {
    expect(entryTexts()).toHaveLength(1);
  });
  expect(reasonOfSecondCard()).toHaveProperty("value", "Wrong car");
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Day board" }));
});

test("a cancel form in use keeps its text and focus when a colleague cancels the card above it", async () => {
  pushRowSharingBookings();
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await openCancelFormOf("10:52–11:37 Wheel alignment", "Wrong car");
  expect(document.activeElement).toBe(reasonOfSecondCard());

  cancelFirstBooking();
  fireEvent(window, new Event("visibilitychange"));

  await waitFor(() => {
    expect(entryTexts()).toHaveLength(1);
  });
  expect(reasonOfSecondCard()).toHaveProperty("value", "Wrong car");
  expect(document.activeElement).toBe(reasonOfSecondCard());
});

test("a cancel form refused after its card moved shows why and takes focus back", async () => {
  pushRowSharingBookings();
  let refuse: () => void = () => undefined;
  server.use(
    http.post(
      "/api/appointments/:id/cancel",
      () =>
        new Promise<Response>((resolve) => {
          refuse = () => {
            resolve(problemResponse(503, "BUSY"));
          };
        }),
    ),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  const second = await openCancelFormOf("10:52–11:37 Wheel alignment", "Wrong car");
  fireEvent.click(within(second).getByRole("button", { name: "Confirm cancel" }));
  cancelFirstBooking();
  fireEvent(window, new Event("visibilitychange"));
  await waitFor(() => {
    expect(entryTexts()).toHaveLength(1);
  });
  expect(reasonOfSecondCard()).toHaveProperty("disabled", true);

  refuse();

  expect(await within(board()).findByText("Busy, try again.")).toBeTruthy();
  expect(reasonOfSecondCard()).toHaveProperty("value", "Wrong car");
  expect(document.activeElement).toBe(reasonOfSecondCard());
});

test("an open cancel form stays open in the other view and closes with the day", async () => {
  pushRowSharingBookings();
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await openCancelFormOf("10:52–11:37 Wheel alignment", "Wrong car");

  fireEvent.click(within(board()).getByLabelText("Technicians"));
  expect(reasonOfSecondCard()).toHaveProperty("value", "Wrong car");

  fireEvent.change(inputByLabel("Board date"), { target: { value: "2027-07-15" } });
  fireEvent.change(inputByLabel("Board date"), { target: { value: BOOKING_DATE } });
  await within(board()).findAllByRole("article");
  expect(within(board()).queryByLabelText("Reason for cancelling")).toBeNull();
});

test("live bookings that only touch keep a cell each", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T10:00`, `${BOOKING_DATE}T10:45`),
    appointmentAt(`${BOOKING_DATE}T10:45`, `${BOOKING_DATE}T11:30`, { id: OTHER_ID }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await within(board()).findAllByRole("article");

  const later = cardCell("10:45–11:30 Wheel alignment");
  expect(cardCell("10:00–10:45 Wheel alignment")).not.toBe(later);
  expect(rowTimeOf(later)).toBe("10:45");
});

test("a day with bookings draws every row from the earliest free start to the latest free end", async () => {
  api.appointments.push(appointmentAt(`${BOOKING_DATE}T09:00`, `${BOOKING_DATE}T09:45`));
  const lastStartOf: Record<string, string> = { [OIL.id]: "17:30", [ALIGNMENT.id]: "17:15" };
  server.use(
    http.get("/api/dealerships/:id/availability", ({ request }) => {
      const search = new URL(request.url).searchParams;
      const serviceTypeId = search.get("serviceTypeId") ?? "";
      return HttpResponse.json({
        dealershipId: RIVERSIDE.id,
        serviceTypeId,
        date: search.get("date"),
        timeZone: RIVERSIDE.timeZone,
        starts: freeStartsBetween("08:00", lastStartOf[serviceTypeId] ?? "08:00")
          .filter((start) => start < "09:00" || start >= "09:45")
          .map((localTime) => ({ localTime, capacity: 1 })),
      });
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await within(board()).findByRole("article");

  await waitFor(() => {
    expect(rowHeaders().at(0)).toBe("08:00");
  });
  expect(rowHeaders()).toEqual(freeStartsBetween("08:00", "17:45"));
  expect(cardCell("09:00–09:45 Wheel alignment").rowSpan).toBe(3);
  expect(rowTimeOf(cardCell("09:00–09:45 Wheel alignment"))).toBe("09:00");
});

test.each(["date", "dealership"] as const)(
  "the cancel message clears when the board %s changes",
  async (changed) => {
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
    fireEvent.change(within(card).getByLabelText("Reason for cancelling"), {
      target: { value: "Customer called" },
    });
    fireEvent.click(within(card).getByRole("button", { name: "Confirm cancel" }));
    await waitFor(() => {
      expect(boardStatus().textContent).toBe("Cancelled 09:30–10:15 Wheel alignment.");
    });

    if (changed === "date") {
      fireEvent.change(inputByLabel("Board date"), { target: { value: "2027-07-15" } });
    } else {
      fireEvent.change(screen.getByLabelText("Board dealership"), {
        target: { value: HILLTOP.id },
      });
    }
    expect(boardStatus().textContent).toBe("");

    if (changed === "date") {
      fireEvent.change(inputByLabel("Board date"), { target: { value: BOOKING_DATE } });
    } else {
      fireEvent.change(screen.getByLabelText("Board dealership"), {
        target: { value: RIVERSIDE.id },
      });
    }
    expect(boardStatus().textContent).toBe("");
  },
);
