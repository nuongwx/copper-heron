import type { Appointment, DayBoard, Dealership } from "@app/contract";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import { SEEDED_STAFF } from "../src/staff/seeded-staff.js";
import { staffStore } from "../src/staff/staff-store.js";
import {
  ALIGNMENT,
  appointmentAt,
  BAYS,
  BOOKING_DATE,
  cachedAppointmentIds,
  DISTRICT_7,
  everythingCached,
  fillValidBooking,
  HILLTOP,
  installScrollSpy,
  OIL,
  problemResponse,
  renderApp,
  RIVERSIDE,
  submitBooking,
  TECHNICIANS,
  waitForIdle,
  cancelDialog,
  confirmCancel,
  openCancelDialog,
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

interface SentWrite {
  path: string;
  staff: string | null;
  named: string;
  key: string | null;
}

interface HeldWrite {
  answer: (response: Response) => void;
}

interface HeldList {
  release: (response?: Response) => void;
}

const server = setupServer();
let seen: SeenRequest[] = [];
let sent: SentWrite[] = [];
let held: HeldWrite[] = [];
let heldLists: HeldList[] = [];
let onBoard: Appointment[] = [];
let unwatchedFetch = globalThis.fetch;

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
      appointments: onBoard.filter(
        (appointment) =>
          appointment.dealershipId === dealershipId &&
          appointment.localStart.startsWith(search.get("date") ?? ""),
      ),
    };
    return HttpResponse.json(board);
  }),
];

function heldWrite(): Promise<Response> {
  return new Promise((resolve) => {
    held.push({ answer: resolve });
  });
}

const heldWriteHandlers = [
  http.post("/api/appointments", heldWrite),
  http.post("/api/appointments/:id/cancel", heldWrite),
];

function watchWrites(): void {
  unwatchedFetch = globalThis.fetch;
  const passOn = unwatchedFetch;
  globalThis.fetch = (input, init) => {
    if (init?.method === "POST") {
      const headers = new Headers(init.headers);
      sent.push({
        path: typeof input === "string" ? input : "",
        staff: headers.get("x-dev-staff-id"),
        named: namedStaff(),
        key: headers.get("idempotency-key"),
      });
    }
    return passOn(input, init);
  };
}

async function settleWhatIsStillHeld(): Promise<void> {
  for (const list of heldLists) list.release();
  await waitFor(() => {
    for (const write of held) write.answer(problemResponse(503, "BUSY"));
    expect(staffStore.isKept()).toBe(false);
  });
  await waitForIdle();
  await nextTask();
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
beforeEach(() => {
  seen = [];
  sent = [];
  held = [];
  heldLists = [];
  onBoard = [];
  server.use(...staffScopedHandlers, ...heldWriteHandlers);
  watchWrites();
  installScrollSpy();
});
afterEach(async () => {
  cleanup();
  await settleWhatIsStillHeld();
  globalThis.fetch = unwatchedFetch;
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

function staffPicker(): HTMLSelectElement {
  const picker = screen.getByLabelText("Acting as");
  if (!(picker instanceof HTMLSelectElement)) throw new Error("staff picker is not a select");
  return picker;
}

function namedStaff(): string {
  return staffPicker().selectedOptions[0].text;
}

function chooseStaff(staffId: string): void {
  fireEvent.change(staffPicker(), { target: { value: staffId } });
}

function switchFailure(): HTMLElement {
  return within(screen.getByRole("banner")).getByRole("alert");
}

function switchStatus(): HTMLElement {
  return within(screen.getByRole("banner")).getByRole("status");
}

function holdListOf(staffId: string): HeldList {
  let settle: (response: Response) => void = () => undefined;
  const answer = new Promise<Response>((resolve) => {
    settle = resolve;
  });
  server.use(
    http.get("/api/dealerships", ({ request }) =>
      request.headers.get("x-dev-staff-id") === staffId ? answer : undefined,
    ),
  );
  const list: HeldList = {
    release: (response = HttpResponse.json(VISIBLE[staffId])) => {
      settle(response);
    },
  };
  heldLists.push(list);
  return list;
}

function listAnswers(): number {
  return inspectorStore.getSnapshot().filter((entry) => entry.path === "/api/dealerships").length;
}

async function letListArrive(list: HeldList, response?: Response): Promise<void> {
  const before = listAnswers();
  list.release(response);
  await waitFor(() => {
    expect(listAnswers()).toBe(before + 1);
  });
  await act(nextTask);
}

async function heldWrites(count: number): Promise<void> {
  await waitFor(() => {
    expect(held).toHaveLength(count);
  });
}

async function expectSettledAs(staff: { id: string; name: string }): Promise<void> {
  await waitFor(() => {
    expect(namedStaff()).toBe(staff.name);
    expect(switchStatus().textContent).toBe("");
  });
  await waitForIdle();
  expect(namedStaff()).toBe(staff.name);
  expect(staffStore.getSnapshot()).toBe(staff.id);
}

const riversideBooking = appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`);

function putOnBoard(appointment: Appointment): void {
  onBoard = [...onBoard.filter((entry) => entry.id !== appointment.id), appointment];
}

function answerBooked(write: HeldWrite): void {
  putOnBoard(riversideBooking);
  write.answer(HttpResponse.json(riversideBooking, { status: 201 }));
}

function answerCancelled(write: HeldWrite, appointment = riversideBooking): void {
  const cancelled: Appointment = { ...appointment, status: "cancelled" };
  putOnBoard(cancelled);
  write.answer(HttpResponse.json(cancelled));
}

async function confirmCancelOnBoard(): Promise<void> {
  const dayBoard = screen.getByRole("region", { name: "Day board" });
  await within(dayBoard).findByRole("button", { name: "Cancel" });
  openCancelDialog();
  confirmCancel("Customer called");
}

async function readyToBook(): Promise<void> {
  renderApp();
  await fillValidBooking();
  await waitForIdle();
}

async function bookAndCancelOnBoard(): Promise<void> {
  const already = held.length;
  submitBooking();
  await heldWrites(already + 1);
  answerBooked(held[already]);
  await screen.findByRole("group", { name: "Booking made" });
  await waitForIdle();
  await confirmCancelOnBoard();
  await heldWrites(already + 2);
  answerCancelled(held[already + 1]);
  await within(bookingMade()).findByText("cancelled");
  await waitForIdle();
}

function bookingMade(): HTMLElement {
  return screen.getByRole("group", { name: "Booking made" });
}

function bookingHeadline(): string {
  return within(screen.getByRole("region", { name: "New booking" })).getByRole("status")
    .textContent;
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

test("a booking pressed while a switch loads is sent as the person the page names", async () => {
  await readyToBook();
  const sam = holdListOf(SAM.id);

  chooseStaff(SAM.id);
  submitBooking();

  await heldWrites(1);
  expect(sent).toMatchObject([{ path: "/api/appointments", staff: RILEY.id, named: "Riley" }]);
  expect(namedStaff()).toBe("Riley");
  expect(switchStatus().textContent).toBe("Switching to Sam…");

  answerBooked(held[0]);
  await screen.findByRole("group", { name: "Booking made" });
  expect(namedStaff()).toBe("Riley");
  sam.release();
  await expectSettledAs(SAM);
});

test("the switch text appears inside a live region that was already on the page", async () => {
  await readyToBook();
  const region = switchStatus();
  expect(region.textContent).toBe("");
  const sam = holdListOf(SAM.id);

  chooseStaff(SAM.id);

  expect(switchStatus()).toBe(region);
  expect(region.textContent).toBe("Switching to Sam…");
  sam.release();
  await expectSettledAs(SAM);
  expect(switchStatus()).toBe(region);
});

test("a cancel confirmed while a switch loads is sent as the person the page names", async () => {
  onBoard = [riversideBooking];
  await readyToBook();
  const sam = holdListOf(SAM.id);

  chooseStaff(SAM.id);
  await confirmCancelOnBoard();

  await heldWrites(1);
  expect(sent).toMatchObject([
    {
      path: `/api/appointments/${riversideBooking.id}/cancel`,
      staff: RILEY.id,
      named: "Riley",
    },
  ]);
  expect(switchStatus().textContent).toBe("Switching to Sam…");

  answerCancelled(held[0]);
  sam.release();
  await expectSettledAs(SAM);
});

test("a switch that fails stays on the old person and says why", async () => {
  await readyToBook();
  const region = switchFailure();
  expect(region.textContent).toBe("");
  const sam = holdListOf(SAM.id);
  chooseStaff(SAM.id);
  expect(namedStaff()).toBe("Riley");
  expect(switchStatus().textContent).toBe("Switching to Sam…");

  sam.release(problemResponse(503, "BUSY"));

  expect(await screen.findByText("Could not switch to Sam. The server answered 503.")).toBeTruthy();
  expect(switchFailure()).toBe(region);
  expect(region.textContent).toBe("Could not switch to Sam. The server answered 503.");
  await expectSettledAs(RILEY);
  submitBooking();
  await heldWrites(1);
  expect(sent).toMatchObject([{ staff: RILEY.id, named: "Riley" }]);
  answerBooked(held[0]);
  await screen.findByRole("group", { name: "Booking made" });
});

test.each([
  { order: "in order", first: SAM, second: LINH, afterFirst: RILEY },
  { order: "out of order", first: LINH, second: SAM, afterFirst: LINH },
])(
  "of two quick switches only the last one wins, answers arriving $order",
  async ({ first, second, afterFirst }) => {
    await readyToBook();
    const lists = { [SAM.id]: holdListOf(SAM.id), [LINH.id]: holdListOf(LINH.id) };
    seen = [];

    chooseStaff(SAM.id);
    expect(namedStaff()).toBe("Riley");
    expect(switchStatus().textContent).toBe("Switching to Sam…");
    chooseStaff(LINH.id);
    expect(namedStaff()).toBe("Riley");
    expect(switchStatus().textContent).toBe("Switching to Linh…");

    await letListArrive(lists[first.id]);
    expect(namedStaff()).toBe(afterFirst.name);
    expect(staffStore.getSnapshot()).toBe(afterFirst.id);
    await screen.findByRole("option", { name: "Wheel alignment" });
    submitBooking();
    await heldWrites(1);
    expect(sent).toMatchObject([{ staff: afterFirst.id, named: afterFirst.name }]);
    held[0].answer(problemResponse(503, "BUSY"));

    await letListArrive(lists[second.id]);
    await expectSettledAs(LINH);
    expect(dealershipPicker().value).toBe(DISTRICT_7.id);
    const loadedAs = seen
      .filter((request) => request.url !== "/api/dealerships")
      .map((request) => request.staff);
    expect(loadedAs).not.toContain(SAM.id);
    expect(loadedAs.at(-1)).toBe(LINH.id);
  },
);

test("choosing the current person again drops the switch that is loading", async () => {
  await readyToBook();
  const sam = holdListOf(SAM.id);
  seen = [];
  chooseStaff(SAM.id);
  expect(switchStatus().textContent).toBe("Switching to Sam…");

  chooseStaff(RILEY.id);

  expect(namedStaff()).toBe("Riley");
  expect(switchStatus().textContent).toBe("");
  await letListArrive(sam);
  await expectSettledAs(RILEY);
  expect(seen).toEqual([]);
  submitBooking();
  await heldWrites(1);
  expect(sent).toMatchObject([{ staff: RILEY.id, named: "Riley" }]);
  answerBooked(held[0]);
  await screen.findByRole("group", { name: "Booking made" });
});

test("a switch that loads during a booking waits for it, the resend included", async () => {
  await readyToBook();
  const sam = holdListOf(SAM.id);
  chooseStaff(SAM.id);
  submitBooking();
  await heldWrites(1);

  await letListArrive(sam);
  held[0].answer(HttpResponse.error());
  await heldWrites(2);

  expect(sent).toMatchObject([
    { staff: RILEY.id, named: "Riley" },
    { staff: RILEY.id, named: "Riley" },
  ]);
  expect(sent[1].key).toBe(sent[0].key);
  expect(namedStaff()).toBe("Riley");
  expect(switchStatus().textContent).toBe("Switching to Sam…");
  expect(bookingHeadline()).toContain("retrying as Riley");

  answerBooked(held[1]);
  await expectSettledAs(SAM);
  expect(within(bookingMade()).getByText("confirmed")).toBeTruthy();
});

test("a switch that loads while a picked alternative is booked waits for it, the resend included", async () => {
  await readyToBook();
  submitBooking();
  await heldWrites(1);
  held[0].answer(
    problemResponse(409, "SLOT_UNAVAILABLE", {
      reason: "no_bay",
      alternatives: [{ localStart: `${BOOKING_DATE}T10:00`, capacity: 1 }],
    }),
  );
  const alternatives = await screen.findByRole("group", { name: "Other free times" });
  const sam = holdListOf(SAM.id);
  chooseStaff(SAM.id);
  fireEvent.click(within(alternatives).getByRole("button", { name: "10:00" }));
  await heldWrites(2);

  await letListArrive(sam);
  expect(namedStaff()).toBe("Riley");
  held[1].answer(HttpResponse.error());
  await heldWrites(3);

  expect(sent.slice(1)).toMatchObject([
    { staff: RILEY.id, named: "Riley" },
    { staff: RILEY.id, named: "Riley" },
  ]);
  expect(sent[2].key).toBe(sent[1].key);
  answerBooked(held[2]);
  await expectSettledAs(SAM);
});

test("two switches waiting for one cancel end on the last person chosen", async () => {
  onBoard = [riversideBooking];
  await readyToBook();
  const lists = { sam: holdListOf(SAM.id), linh: holdListOf(LINH.id) };
  await confirmCancelOnBoard();
  await heldWrites(1);
  chooseStaff(SAM.id);
  await letListArrive(lists.sam);
  chooseStaff(LINH.id);
  await letListArrive(lists.linh);
  expect(namedStaff()).toBe("Riley");
  seen = [];

  answerCancelled(held[0]);

  await expectSettledAs(LINH);
  expect(seen.map((request) => request.staff)).not.toContain(SAM.id);
});

test.each([
  { ending: "fails", response: () => problemResponse(503, "BUSY") },
  { ending: "loads", response: () => HttpResponse.json(VISIBLE[SAM.id]) },
])("an older switch that $ending leaves the newer one's text alone", async ({ response }) => {
  await readyToBook();
  const lists = { sam: holdListOf(SAM.id), linh: holdListOf(LINH.id) };
  chooseStaff(SAM.id);
  chooseStaff(LINH.id);

  await letListArrive(lists.sam, response());

  expect(switchStatus().textContent).toBe("Switching to Linh…");
  expect(within(screen.getByRole("banner")).queryByText(/Could not switch/)).toBeNull();
  lists.linh.release();
  await expectSettledAs(LINH);
});

test("a switch that loads during a cancel waits for its answer", async () => {
  onBoard = [riversideBooking];
  await readyToBook();
  const linh = holdListOf(LINH.id);
  chooseStaff(LINH.id);
  await confirmCancelOnBoard();
  await heldWrites(1);

  await letListArrive(linh);
  expect(namedStaff()).toBe("Riley");
  expect(switchStatus().textContent).toBe("Switching to Linh…");

  answerCancelled(held[0]);
  await expectSettledAs(LINH);
  expect(cachedAppointmentIds()).toEqual([]);
});

test("a switch that loads while the cancel dialog is open waits until it closes", async () => {
  onBoard = [riversideBooking];
  await readyToBook();
  const linh = holdListOf(LINH.id);
  chooseStaff(LINH.id);
  openCancelDialog();

  await letListArrive(linh);
  expect(namedStaff()).toBe("Riley");
  expect(cancelDialog().textContent).toContain("09:30–10:15");
  confirmCancel("Customer called");
  await heldWrites(1);
  expect(sent).toMatchObject([{ staff: RILEY.id, named: "Riley" }]);
  held[0].answer(problemResponse(503, "BUSY"));

  expect(await within(cancelDialog()).findByText("Busy, try again.")).toBeTruthy();
  await waitForIdle();
  expect(namedStaff()).toBe("Riley");
  fireEvent.click(within(cancelDialog()).getByRole("button", { name: "Keep booking" }));
  await expectSettledAs(LINH);
});

test("a switch that loads during a race waits for its bookings", async () => {
  await readyToBook();
  const sam = holdListOf(SAM.id);
  chooseStaff(SAM.id);
  fireEvent.change(screen.getByLabelText("Number of requests"), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "Run race" }));
  await heldWrites(2);

  await letListArrive(sam);
  expect(namedStaff()).toBe("Riley");
  expect(sent).toMatchObject([
    { staff: RILEY.id, named: "Riley" },
    { staff: RILEY.id, named: "Riley" },
  ]);

  for (const write of held) write.answer(problemResponse(503, "BUSY"));
  await expectSettledAs(SAM);
});

test("a cancelled booking stays cancelled in its confirmation after a switch", async () => {
  await readyToBook();
  await bookAndCancelOnBoard();

  chooseStaff(SAM.id);
  await waitFor(() => {
    expect(staffStore.getSnapshot()).toBe(SAM.id);
  });
  await waitForIdle();

  expect(within(bookingMade()).getByText("cancelled")).toBeTruthy();
  expect(bookingHeadline()).toBe("Cancelled 09:30–10:15 on 2027-07-14.");
});

test("a cancel answered while a switch waits for it still shows in the confirmation", async () => {
  await readyToBook();
  submitBooking();
  await heldWrites(1);
  answerBooked(held[0]);
  await screen.findByRole("group", { name: "Booking made" });
  await waitForIdle();
  const sam = holdListOf(SAM.id);
  chooseStaff(SAM.id);
  await confirmCancelOnBoard();
  await heldWrites(2);
  await letListArrive(sam);

  answerCancelled(held[1]);
  await expectSettledAs(SAM);

  expect(within(bookingMade()).getByText("cancelled")).toBeTruthy();
  expect(bookingHeadline()).toBe("Cancelled 09:30–10:15 on 2027-07-14.");
});

test("a switch to someone who cannot see the dealership keeps no other booking of it cached", async () => {
  const earlier = appointmentAt(`${BOOKING_DATE}T11:00`, `${BOOKING_DATE}T11:45`, {
    id: "a0000000-0000-4000-8000-000000000002",
    contact: { name: "Kim Earlier", email: "kim@example.test", phone: null },
  });
  onBoard = [earlier];
  await readyToBook();
  await confirmCancelOnBoard();
  await heldWrites(1);
  answerCancelled(held[0], earlier);
  await waitFor(() => {
    expect(cachedAppointmentIds()).toEqual([earlier.id]);
  });
  await waitForIdle();
  await bookAndCancelOnBoard();
  expect(cachedAppointmentIds()).toContain(earlier.id);
  expect(everythingCached()).toContain("Kim Earlier");
  seen = [];

  chooseStaff(LINH.id);
  await waitFor(() => {
    expect(staffStore.getSnapshot()).toBe(LINH.id);
  });
  await waitForIdle();

  expect(cachedAppointmentIds()).not.toContain(earlier.id);
  expect(everythingCached()).not.toContain("Kim Earlier");
  expect(within(bookingMade()).getByText("cancelled")).toBeTruthy();
  expect(bookingHeadline()).toBe("Cancelled 09:30–10:15 on 2027-07-14.");
  expect(seen.filter((request) => mentionsAny(request.url, [RIVERSIDE, HILLTOP]))).toEqual([]);
});
