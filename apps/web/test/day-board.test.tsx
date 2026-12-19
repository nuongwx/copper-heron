import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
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
    expect(within(board()).getByText("cancelled")).toBeTruthy();
  });
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Day board" }));
});

test("a cancelled card and a new card at the same start each fill their own rows from that start", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T15:00`, `${BOOKING_DATE}T16:00`, { status: "cancelled" }),
    appointmentAt(`${BOOKING_DATE}T15:00`, `${BOOKING_DATE}T16:00`, {
      id: "a0000000-0000-4000-8000-000000000002",
    }),
    appointmentAt(`${BOOKING_DATE}T15:30`, `${BOOKING_DATE}T16:30`, {
      id: "a0000000-0000-4000-8000-000000000003",
      status: "cancelled",
      serviceTypeId: OIL.id,
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await waitFor(() => {
    expect(within(board()).getAllByRole("article")).toHaveLength(3);
  });

  const cells = within(board())
    .getAllByRole("article")
    .map((card) => card.closest("td"));
  expect(new Set(cells).size).toBe(3);
  const byName = within(board())
    .getAllByRole("article")
    .map((card) => {
      const cell = card.closest("td");
      if (cell === null) throw new Error("card outside a cell");
      return {
        name: card.getAttribute("aria-label"),
        status: card.className,
        row: rowTimeOf(cell),
        rowSpan: cell.rowSpan,
      };
    });
  expect(byName).toEqual(
    expect.arrayContaining([
      {
        name: "15:00–16:00 Wheel alignment",
        status: "appointment status-confirmed",
        row: "15:00",
        rowSpan: 4,
      },
      {
        name: "15:00–16:00 Wheel alignment",
        status: "appointment status-cancelled",
        row: "15:00",
        rowSpan: 4,
      },
      {
        name: "15:30–16:30 Oil change",
        status: "appointment status-cancelled",
        row: "15:30",
        rowSpan: 4,
      },
    ]),
  );
  expect(cardCell("15:30–16:30 Oil change").classList.contains("busy")).toBe(false);
  const header = within(board()).getByRole("columnheader", { name: "Alignment 1" });
  expect(header.getAttribute("colspan")).toBe("3");
});

test("a cancelled card's extra sub-column splits only the rows its card covers", async () => {
  api.appointments.push(
    appointmentAt(`${BOOKING_DATE}T09:00`, `${BOOKING_DATE}T10:00`, {
      id: "a0000000-0000-4000-8000-000000000004",
    }),
    appointmentAt(`${BOOKING_DATE}T12:00`, `${BOOKING_DATE}T12:45`, {
      id: "a0000000-0000-4000-8000-000000000005",
      bay: BAYS[1],
      technician: TECHNICIANS[1],
      serviceTypeId: OIL.id,
    }),
    appointmentAt(`${BOOKING_DATE}T15:00`, `${BOOKING_DATE}T16:00`, { status: "cancelled" }),
    appointmentAt(`${BOOKING_DATE}T15:00`, `${BOOKING_DATE}T16:00`, {
      id: "a0000000-0000-4000-8000-000000000002",
    }),
  );
  renderApp();
  await openBoardOn(BOOKING_DATE);
  await waitFor(() => {
    expect(within(board()).getAllByRole("article")).toHaveLength(4);
  });
  const table = within(board()).getByRole("table");
  const rowAt = (time: string) => {
    const row = Array.from(table.querySelectorAll("tbody tr")).find(
      (candidate) => candidate.querySelector("th")?.textContent === time,
    );
    if (!(row instanceof HTMLTableRowElement)) throw new Error(`no row at ${time}`);
    return Array.from(row.cells).map((cell) => ({
      card: cell.querySelector("article")?.getAttribute("aria-label") ?? null,
      colSpan: cell.colSpan,
    }));
  };

  expect(rowAt("09:00")).toEqual([
    { card: null, colSpan: 1 },
    { card: "09:00–10:00 Wheel alignment", colSpan: 2 },
    { card: null, colSpan: 1 },
  ]);
  expect(rowAt("12:00")).toEqual([
    { card: null, colSpan: 1 },
    { card: null, colSpan: 2 },
    { card: "12:00–12:45 Oil change", colSpan: 1 },
  ]);
  expect(rowAt("15:00")).toEqual([
    { card: null, colSpan: 1 },
    { card: "15:00–16:00 Wheel alignment", colSpan: 1 },
    { card: "15:00–16:00 Wheel alignment", colSpan: 1 },
    { card: null, colSpan: 1 },
  ]);
  expect(rowAt("15:15")).toEqual([
    { card: null, colSpan: 1 },
    { card: null, colSpan: 1 },
  ]);
  expect(Array.from(table.querySelectorAll("col")).map((col) => [col.className, col.span])).toEqual(
    [
      ["time-column", 1],
      ["lane-column", 2],
      ["lane-column", 1],
    ],
  );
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
