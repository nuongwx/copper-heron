import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inspectorStore } from "../src/debug/inspector-store.js";
import { SEEDED_STAFF } from "../src/staff/seeded-staff.js";
import { staffStore } from "../src/staff/staff-store.js";
import {
  appointmentAt,
  bookingForm,
  BOOKING_DATE,
  createFakeApi,
  expectedBody,
  expectInlineError,
  expectNoInlineError,
  fillValidBooking,
  formControls,
  HILLTOP,
  inputByLabel,
  installScrollSpy,
  OIL,
  problemResponse,
  recordBooking,
  referenceHandlers,
  renderApp,
  RIVERSIDE,
  submitBooking,
  waitForIdle,
  type FakeApi,
} from "./booking-fixtures.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNCONFIRMED = "We could not confirm this booking. Check the board before booking again.";
const RESENDING = "No answer yet. Sending the same booking once more, retrying as Riley…";
const [RILEY, SAM] = SEEDED_STAFF;
const NO_ANSWER_WINDOW_MS = 100;
const NEVER_TIMES_OUT_MS = 600_000;

const server = setupServer();
let api: FakeApi = createFakeApi();
let scrollSpy = installScrollSpy();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
beforeEach(() => {
  api = createFakeApi();
  server.use(...referenceHandlers(api));
  scrollSpy = installScrollSpy();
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

const booked = appointmentAt(`${BOOKING_DATE}T09:30`, `${BOOKING_DATE}T10:15`);

function answerInOrder(responses: (() => Response | Promise<Response>)[]) {
  return http.post("/api/appointments", async ({ request }) => {
    await recordBooking(api, request);
    const next = responses.at(api.bookings.length - 1);
    if (next === undefined) throw new Error("unexpected booking call");
    return next();
  });
}

function created(appointment = booked): () => Response {
  return () => {
    api.appointments.push(appointment);
    return HttpResponse.json(appointment, { status: 201 });
  };
}

function networkError(): () => Response {
  return () => HttpResponse.error();
}

function noAnswer(): () => Promise<Response> {
  return async () => {
    await delay("infinite");
    return HttpResponse.json(booked, { status: 201 });
  };
}

function heldAnswer(): { respond: () => Promise<Response>; answer: (response: Response) => void } {
  let answer: (response: Response) => void = () => undefined;
  const respond = () =>
    new Promise<Response>((resolve) => {
      answer = resolve;
    });
  return {
    respond,
    answer: (response) => {
      answer(response);
    },
  };
}

function staffPicker(): HTMLSelectElement {
  const picker = screen.getByLabelText("Acting as");
  if (!(picker instanceof HTMLSelectElement)) throw new Error("staff picker is not a select");
  return picker;
}

function slotUnavailable(alternatives: { localStart: string; capacity: number }[]) {
  return () => problemResponse(409, "SLOT_UNAVAILABLE", { reason: "no_bay", alternatives });
}

async function bookingAnnouncement(): Promise<HTMLElement> {
  return within(screen.getByRole("region", { name: "New booking" })).findByRole("status");
}

test("submits a valid booking and shows the pinned bay and technician", async () => {
  server.use(answerInOrder([created()]));
  renderApp();
  await fillValidBooking();

  submitBooking();

  const confirmation = await screen.findByRole("group", { name: "Booking made" });
  expect(within(confirmation).getByText("Alignment 1")).toBeTruthy();
  expect(within(confirmation).getByText("Ana")).toBeTruthy();
  expect(within(confirmation).getByText("09:30–10:15")).toBeTruthy();
  expect(within(confirmation).getByText("confirmed")).toBeTruthy();
  expect(api.bookings).toHaveLength(1);
  expect(api.bookings[0].body).toEqual(expectedBody("09:30"));
  expect(api.bookings[0].key).toMatch(UUID);
});

test("shows alternatives on refusal and books one on click", async () => {
  server.use(
    answerInOrder([
      slotUnavailable([
        { localStart: `${BOOKING_DATE}T10:00`, capacity: 2 },
        { localStart: `${BOOKING_DATE}T10:15`, capacity: 1 },
        { localStart: "2027-07-15T09:00", capacity: 1 },
      ]),
      created(appointmentAt(`${BOOKING_DATE}T10:15`, `${BOOKING_DATE}T11:00`)),
    ]),
  );
  renderApp();
  await fillValidBooking();
  fireEvent.click(screen.getByLabelText("Suggest other times if this one is not free"));

  submitBooking();

  const alternatives = await screen.findByRole("group", { name: "Other free times" });
  expect((await bookingAnnouncement()).textContent).toContain(
    "No bay that can do this work is free at that time.",
  );
  expect(
    within(alternatives)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["10:00", "10:15", "Thu 15 Jul 09:00"]);

  fireEvent.click(within(alternatives).getByRole("button", { name: "10:15" }));

  const confirmation = await screen.findByRole("group", { name: "Booking made" });
  expect(within(confirmation).getByText("10:15–11:00")).toBeTruthy();
  expect(api.bookings).toHaveLength(2);
  expect(api.bookings[0].body).toMatchObject({ alternatives: { count: 3, withinDays: 7 } });
  expect(api.bookings[1].body).toEqual({
    ...expectedBody("10:15"),
    alternatives: { count: 3, withinDays: 7 },
  });
  expect(api.bookings[1].key).not.toBe(api.bookings[0].key);
  expect(inputByLabel("Start time").value).toBe("10:15");
});

test("submit disabled while in flight", async () => {
  let answer: (response: Response) => void = () => undefined;
  server.use(
    http.post("/api/appointments", async ({ request }) => {
      await recordBooking(api, request);
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    }),
  );
  renderApp();
  await fillValidBooking();

  submitBooking();

  await waitFor(() => {
    expect(api.bookings).toHaveLength(1);
  });
  const controls = formControls();
  expect(controls.length).toBeGreaterThan(8);
  expect(controls.filter((control) => !control.disabled)).toEqual([]);
  expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", true);

  answer(problemResponse(409, "SLOT_UNAVAILABLE", { reason: "taken" }));

  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", false);
  });
  expect(inputByLabel("Name").disabled).toBe(false);
});

test("second submit while in flight sends nothing", async () => {
  server.use(
    http.post("/api/appointments", async ({ request }) => {
      await recordBooking(api, request);
      await delay(30);
      return HttpResponse.json(booked, { status: 201 });
    }),
  );
  renderApp();
  await fillValidBooking();
  const form = bookingForm();

  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  fireEvent.submit(form);

  await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings).toHaveLength(1);
});

test("form closed after a booking", async () => {
  server.use(
    answerInOrder([created(), created({ ...booked, id: "a0000000-0000-4000-8000-000000000002" })]),
  );
  renderApp();
  await fillValidBooking();
  submitBooking();
  await screen.findByRole("group", { name: "Booking made" });

  fireEvent.submit(bookingForm());
  submitBooking();
  await delay(20);

  expect(api.bookings).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", true);

  fireEvent.click(screen.getByRole("button", { name: "New booking" }));
  expect(screen.queryByRole("group", { name: "Booking made" })).toBeNull();
  expect(inputByLabel("Name").value).toBe("");
  await fillValidBooking();
  submitBooking();

  await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings).toHaveLength(2);
  expect(api.bookings[1].key).not.toBe(api.bookings[0].key);
});

test("timeout resends once with the same key", async () => {
  server.use(
    answerInOrder([
      async () => {
        await delay("infinite");
        return HttpResponse.json(booked, { status: 201 });
      },
      created(),
    ]),
  );
  renderApp(NO_ANSWER_WINDOW_MS);
  await fillValidBooking();

  submitBooking();

  await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings).toHaveLength(2);
  expect(api.bookings[1].key).toBe(api.bookings[0].key);
  expect(api.bookings[1].body).toEqual(api.bookings[0].body);
});

test("unmounting during the first attempt cancels the resend", async () => {
  server.use(answerInOrder([noAnswer(), created()]));
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  onTestFinished(() => {
    fetchSpy.mockRestore();
  });
  const bookingSignals = () =>
    fetchSpy.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([, init]) => init?.signal);
  const view = renderApp(NEVER_TIMES_OUT_MS);
  await fillValidBooking();
  submitBooking();
  await waitFor(() => {
    expect(api.bookings).toHaveLength(1);
  });
  expect(bookingSignals().map((signal) => signal?.aborted)).toEqual([false]);

  view.unmount();

  expect(bookingSignals().map((signal) => signal?.aborted)).toEqual([true]);
  await waitFor(() => {
    expect(inspectorStore.getSnapshot().filter((entry) => entry.method === "POST")).toHaveLength(1);
  });
  await delay(0);
  expect(bookingSignals()).toHaveLength(1);
  expect(api.bookings).toHaveLength(1);
});

test("second failure returns to the form and refreshes the board", async () => {
  server.use(answerInOrder([networkError(), networkError()]));
  renderApp();
  await fillValidBooking();
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe(BOOKING_DATE);
  });
  const boardGetsBefore = api.boardDates.length;

  submitBooking();

  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(UNCONFIRMED);
  });
  await waitFor(() => {
    expect(api.boardDates.length).toBe(boardGetsBefore + 1);
  });
  await delay(20);
  expect(api.boardDates.length).toBe(boardGetsBefore + 1);
  expect(api.bookings).toHaveLength(2);
  expect(inputByLabel("Name").value).toBe("Jo Bloggs");
  expect(inputByLabel("Email").value).toBe("jo@example.test");
  expect(inputByLabel("Identifier 1 value").value).toBe("AB12 CDE");
  expect(inputByLabel("Start time").value).toBe("09:30");
  expect(inputByLabel("Date").value).toBe(BOOKING_DATE);
  expect(inputByLabel("Name").disabled).toBe(false);
});

test("network error and 503 keep the key", async () => {
  server.use(
    answerInOrder([
      networkError(),
      networkError(),
      () => problemResponse(503, "RESOURCE_BUSY"),
      created(),
    ]),
  );
  renderApp();
  await fillValidBooking();

  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(UNCONFIRMED);
  });
  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain("Busy, try again.");
  });
  submitBooking();
  await screen.findByRole("group", { name: "Booking made" });

  expect(api.bookings).toHaveLength(4);
  const [first] = api.bookings;
  expect(first.key).toMatch(UUID);
  expect(api.bookings.map((call) => call.key)).toEqual([
    first.key,
    first.key,
    first.key,
    first.key,
  ]);
});

test("a final answer starts a new key", async () => {
  server.use(
    answerInOrder([
      slotUnavailable([]),
      () =>
        problemResponse(422, "OUTSIDE_HOURS", {
          detail: "The appointment does not fit the opening hours",
        }),
      created(),
    ]),
  );
  renderApp();
  await fillValidBooking();

  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain("No bay");
  });
  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(
      "The appointment does not fit the opening hours",
    );
  });
  submitBooking();
  await screen.findByRole("group", { name: "Booking made" });

  const keys = api.bookings.map((call) => call.key);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(3);
  expect(api.bookings.map((call) => call.body)).toEqual([
    expectedBody("09:30"),
    expectedBody("09:30"),
    expectedBody("09:30"),
  ]);
});

test.each([502, 504])("gateway answer %i keeps the key", async (status) => {
  server.use(answerInOrder([() => new HttpResponse("upstream failed", { status }), created()]));
  renderApp();
  await fillValidBooking();

  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(
      "The server could not finish this booking.",
    );
  });
  submitBooking();
  await screen.findByRole("group", { name: "Booking made" });

  expect(api.bookings).toHaveLength(2);
  expect(api.bookings[1].key).toBe(api.bookings[0].key);
});

test("server error keeps the key", async () => {
  server.use(answerInOrder([() => problemResponse(500, "INTERNAL"), created()]));
  renderApp();
  await fillValidBooking();

  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(
      "The server could not finish this booking.",
    );
  });
  submitBooking();
  await screen.findByRole("group", { name: "Booking made" });

  expect(api.bookings).toHaveLength(2);
  expect(api.bookings[1].key).toBe(api.bookings[0].key);
});

test("a form change starts a new key", async () => {
  server.use(answerInOrder([() => problemResponse(503, "RESOURCE_BUSY"), created()]));
  renderApp();
  await fillValidBooking();

  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain("Busy, try again.");
  });
  fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "020 7946 0000" } });
  submitBooking();
  await screen.findByRole("group", { name: "Booking made" });

  expect(api.bookings[1].key).not.toBe(api.bookings[0].key);
});

test("a created booking with an unreadable body is shown as booked and never resent", async () => {
  server.use(
    answerInOrder([
      () => {
        api.appointments.push(booked);
        return HttpResponse.json({ id: "not-a-booking" }, { status: 201 });
      },
    ]),
  );
  renderApp();
  await fillValidBooking();
  await waitFor(() => {
    expect(api.boardDates.at(-1)).toBe(BOOKING_DATE);
  });
  const boardGetsBefore = api.boardDates.length;

  submitBooking();

  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(
      "The booking was made, but its details could not be read.",
    );
  });
  await waitFor(() => {
    expect(api.boardDates.length).toBeGreaterThan(boardGetsBefore);
  });
  submitBooking();
  await delay(20);
  expect(api.bookings).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "New booking" })).toBeTruthy();
});

test("invalid form shows field errors and sends nothing", async () => {
  server.use(answerInOrder([]));
  renderApp();
  await fillValidBooking();
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "" } });

  submitBooking();

  expect((await bookingAnnouncement()).textContent).toContain("Check the marked fields.");
  expect(screen.getByText("An email or a phone number is required")).toBeTruthy();
  expect(api.bookings).toHaveLength(0);
});

test.each([
  "The dealership is closed on that day.",
  "The dealership is closed for part or all of that time.",
])("a rule answer shows the server's own detail: %s", async (detail) => {
  server.use(answerInOrder([() => problemResponse(422, "OUTSIDE_HOURS", { detail })]));
  renderApp();
  await fillValidBooking();

  submitBooking();

  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toBe(detail);
  });
});

test.each([
  ["OUTSIDE_HOURS", "The appointment does not fit inside the opening hours."],
  ["DST_GAP", "That local time does not exist on this day, because the clocks go forward."],
])("a %s answer with a blank detail falls back to the page's own words", async (code, words) => {
  server.use(answerInOrder([() => problemResponse(422, code, { detail: " " })]));
  renderApp();
  await fillValidBooking();

  submitBooking();

  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toBe(words);
  });
});

test("a reused request key keeps the page's instruction to submit again", async () => {
  server.use(
    answerInOrder([
      () =>
        problemResponse(422, "IDEMPOTENCY_KEY_REUSED", {
          detail: "The key was already used with a different request",
        }),
    ]),
  );
  renderApp();
  await fillValidBooking();

  submitBooking();

  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toBe(
      "This request key was already used for a different booking. Submit again to send it fresh.",
    );
  });
});

test("a client-side validation failure focuses the first invalid field", async () => {
  server.use(answerInOrder([]));
  renderApp();
  await fillValidBooking();
  const outcome = screen.getByRole("group", { name: "Booking outcome" });

  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "" } });
  submitBooking();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
  });
  expect(within(outcome).getByRole("status").textContent).toContain("Check the marked fields.");

  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Jo Bloggs" } });
  submitBooking();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByLabelText("Email"));
  });

  fireEvent.change(screen.getByLabelText("Identifier 1 value"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "25:00" } });
  submitBooking();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByLabelText("Start time"));
  });

  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "09:30" } });
  submitBooking();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByLabelText("Identifier 1 value"));
  });
  expect(api.bookings).toHaveLength(0);
});

test("a free start fills the time", async () => {
  renderApp();
  await fillValidBooking("");
  const picks = await screen.findByRole("group", { name: "Free starts" });

  fireEvent.click(await within(picks).findByRole("button", { name: "10:00" }));

  expect(inputByLabel("Start time").value).toBe("10:00");
});

test("date and start time are typed as YYYY-MM-DD and 24-hour HH:mm", async () => {
  renderApp();
  await screen.findByRole("option", { name: "Wheel alignment" });

  expect(inputByLabel("Date").type).toBe("text");
  expect(inputByLabel("Date").placeholder).toBe("YYYY-MM-DD");
  expect(inputByLabel("Start time").type).toBe("text");
  expect(inputByLabel("Start time").placeholder).toBe("HH:mm");
});

test.each(["12/21/2027", "2027-7-14", "2027-07-14T09:30", ""])(
  "an invalid date %j shows an inline error and sends nothing",
  async (typed) => {
    server.use(answerInOrder([]));
    renderApp();
    await fillValidBooking();
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: typed } });

    submitBooking();

    expect((await bookingAnnouncement()).textContent).toContain("Check the marked fields.");
    expectInlineError(inputByLabel("Date"), "YYYY-MM-DD");
    expectNoInlineError(inputByLabel("Start time"));
    await delay(20);
    expect(api.bookings).toHaveLength(0);
  },
);

test.each(["9:30 AM", "09:30 PM", "09:30:00", "0930", ""])(
  "an invalid start time %j shows an inline error and sends nothing",
  async (typed) => {
    server.use(answerInOrder([]));
    renderApp();
    await fillValidBooking();
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: typed } });

    submitBooking();

    expect((await bookingAnnouncement()).textContent).toContain("Check the marked fields.");
    expectInlineError(inputByLabel("Start time"), "HH:mm");
    expectNoInlineError(inputByLabel("Date"));
    await delay(20);
    expect(api.bookings).toHaveLength(0);
  },
);

test.each([
  ["2027-02-30", "This date does not exist."],
  ["2027/01/05", "Use the format YYYY-MM-DD."],
  ["1999-12-31", "Use a year from 2000 to 2099."],
])("a date %j shows the contract message %j and sends nothing", async (typed, message) => {
  server.use(answerInOrder([]));
  renderApp();
  await fillValidBooking();
  fireEvent.change(screen.getByLabelText("Date"), { target: { value: typed } });

  submitBooking();

  expect((await bookingAnnouncement()).textContent).toContain("Check the marked fields.");
  expectInlineError(inputByLabel("Date"), message);
  await delay(20);
  expect(api.bookings).toHaveLength(0);
});

test.each([
  ["25:00", "This time does not exist."],
  ["9:30", "Use the 24-hour format HH:mm."],
])("a start time %j shows the contract message %j and sends nothing", async (typed, message) => {
  server.use(answerInOrder([]));
  renderApp();
  await fillValidBooking();
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: typed } });

  submitBooking();

  expect((await bookingAnnouncement()).textContent).toContain("Check the marked fields.");
  expectInlineError(inputByLabel("Start time"), message);
  await delay(20);
  expect(api.bookings).toHaveLength(0);
});

test("leaving a date or time field with an invalid entry marks it until it is corrected", async () => {
  renderApp();
  await fillValidBooking();
  const date = inputByLabel("Date");
  const time = inputByLabel("Start time");

  fireEvent.change(date, { target: { value: "14/07/2027" } });
  fireEvent.blur(date);
  fireEvent.change(time, { target: { value: "2:30 PM" } });
  fireEvent.blur(time);

  expectInlineError(date, "YYYY-MM-DD");
  expectInlineError(time, "HH:mm");

  fireEvent.change(date, { target: { value: BOOKING_DATE } });
  fireEvent.change(time, { target: { value: "14:30" } });

  expectNoInlineError(date);
  expectNoInlineError(time);
});

test("a typed date and 24-hour time submit the same body as before", async () => {
  server.use(
    answerInOrder([created(appointmentAt(`${BOOKING_DATE}T14:05`, `${BOOKING_DATE}T14:50`))]),
  );
  renderApp();
  await fillValidBooking("14:05");

  submitBooking();

  await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings).toHaveLength(1);
  expect(api.bookings[0].body).toEqual(expectedBody("14:05"));
});

test("a free start fills HH:mm into the start box and clears its error", async () => {
  renderApp();
  await fillValidBooking("9.30");
  const time = inputByLabel("Start time");
  fireEvent.blur(time);
  expectInlineError(time, "HH:mm");
  const picks = await screen.findByRole("group", { name: "Free starts" });

  fireEvent.click(await within(picks).findByRole("button", { name: "10:00" }));

  expect(time.value).toBe("10:00");
  expectNoInlineError(time);
});

test("alternatives are withdrawn once the form changes", async () => {
  server.use(
    answerInOrder([slotUnavailable([{ localStart: `${BOOKING_DATE}T10:00`, capacity: 1 }])]),
  );
  renderApp();
  await fillValidBooking();
  submitBooking();
  await screen.findByRole("group", { name: "Other free times" });

  fireEvent.change(screen.getByLabelText("Service type"), { target: { value: OIL.id } });

  expect(screen.queryByRole("group", { name: "Other free times" })).toBeNull();
});

test("after Book the outcome scrolls into view and takes focus", async () => {
  server.use(
    answerInOrder([
      slotUnavailable([{ localStart: `${BOOKING_DATE}T10:00`, capacity: 1 }]),
      () =>
        problemResponse(422, "OUTSIDE_HOURS", {
          detail: "The appointment does not fit the opening hours",
        }),
      () => problemResponse(503, "RESOURCE_BUSY"),
      created(),
    ]),
  );
  renderApp();
  await fillValidBooking();
  const outcome = screen.getByRole("group", { name: "Booking outcome" });
  const expectOutcomeShown = () => {
    expect(document.activeElement).toBe(outcome);
    expect(scrollSpy.mock.contexts.at(-1)).toBe(outcome);
    expect(scrollSpy.mock.calls.at(-1)).toEqual([{ block: "nearest" }]);
  };

  submitBooking();
  await within(outcome).findByRole("group", { name: "Other free times" });
  expectOutcomeShown();

  for (const expected of ["The appointment does not fit", "Busy, try again."]) {
    scrollSpy.mockClear();
    submitBooking();
    await waitFor(() => {
      expect(within(outcome).getByRole("status").textContent).toContain(expected);
    });
    await waitFor(expectOutcomeShown);
  }

  scrollSpy.mockClear();
  submitBooking();
  await within(outcome).findByRole("group", { name: "Booking made" });
  await waitFor(expectOutcomeShown);

  fireEvent.click(within(outcome).getByRole("button", { name: "New booking" }));
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByLabelText("Dealership"));
  });
});

test("inputs and button stay disabled through the automatic resend", async () => {
  const resend = heldAnswer();
  server.use(answerInOrder([noAnswer(), resend.respond]));
  renderApp(NO_ANSWER_WINDOW_MS);
  await fillValidBooking();

  submitBooking();

  await waitFor(() => {
    expect(api.bookings).toHaveLength(2);
  });
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toBe(RESENDING);
  });
  const controls = formControls();
  expect(controls.length).toBeGreaterThan(8);
  expect(controls.filter((control) => !control.disabled)).toEqual([]);
  expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", true);

  resend.answer(created()());
  await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings).toHaveLength(2);
});

test("staff picker is locked while a booking is in flight, the resend included", async () => {
  const resend = heldAnswer();
  server.use(answerInOrder([noAnswer(), resend.respond]));
  renderApp(NO_ANSWER_WINDOW_MS);
  await fillValidBooking();
  expect(staffPicker().disabled).toBe(false);

  submitBooking();

  await waitFor(() => {
    expect(api.bookings).toHaveLength(1);
  });
  expect(staffPicker().disabled).toBe(true);
  await waitFor(() => {
    expect(api.bookings).toHaveLength(2);
  });
  expect(staffPicker().disabled).toBe(true);

  resend.answer(created()());
  await screen.findByRole("group", { name: "Booking made" });
  await waitFor(() => {
    expect(staffPicker().disabled).toBe(false);
  });
});

test("the automatic resend carries the staff member the booking started under", async () => {
  server.use(
    answerInOrder([
      async () => {
        staffStore.select(SAM.id);
        return noAnswer()();
      },
      created(),
    ]),
  );
  renderApp(NO_ANSWER_WINDOW_MS);
  await fillValidBooking();

  submitBooking();

  await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings.map((call) => call.staff)).toEqual([RILEY.id, RILEY.id]);
  expect(api.bookings[1].key).toBe(api.bookings[0].key);
});

test("switching staff keeps the form, a kept key and a shown booking", async () => {
  server.use(answerInOrder([networkError(), networkError(), created()]));
  renderApp();
  await fillValidBooking();
  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(UNCONFIRMED);
  });
  server.use(
    http.get("/api/dealerships", async () => {
      await delay(30);
      return HttpResponse.json([RIVERSIDE, HILLTOP]);
    }),
  );

  fireEvent.change(staffPicker(), { target: { value: SAM.id } });
  await waitForIdle();

  expect(inputByLabel("Name").value).toBe("Jo Bloggs");
  expect((await bookingAnnouncement()).textContent).toContain(UNCONFIRMED);
  submitBooking();
  const confirmation = await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings).toHaveLength(3);
  expect(api.bookings[2].key).toBe(api.bookings[0].key);
  expect(api.bookings[2].staff).toBe(RILEY.id);

  fireEvent.change(staffPicker(), { target: { value: RILEY.id } });
  await waitForIdle();

  expect(confirmation.isConnected).toBe(true);
  expect(screen.getByRole("group", { name: "Booking made" })).toBe(confirmation);
  expect(screen.getByRole("button", { name: "Book" })).toHaveProperty("disabled", true);
});

test("cancelling the booking on show updates its confirmation", async () => {
  server.use(
    answerInOrder([created()]),
    http.post("/api/appointments/:id/cancel", () => {
      const cancelled = { ...booked, status: "cancelled" as const };
      api.appointments = [cancelled];
      return HttpResponse.json(cancelled);
    }),
  );
  renderApp();
  await fillValidBooking();
  submitBooking();
  const confirmation = await screen.findByRole("group", { name: "Booking made" });
  expect(within(confirmation).getByText("confirmed")).toBeTruthy();

  const dayBoard = screen.getByRole("region", { name: "Day board" });
  const card = await within(dayBoard).findByRole("article");
  fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
  fireEvent.change(within(card).getByLabelText("Reason for cancelling"), {
    target: { value: "Customer called" },
  });
  fireEvent.click(within(card).getByRole("button", { name: "Confirm cancel" }));

  await waitFor(() => {
    expect(
      within(screen.getByRole("group", { name: "Booking made" })).getByText("cancelled"),
    ).toBeTruthy();
  });
  const headline = (await bookingAnnouncement()).textContent;
  expect(headline).toBe("Cancelled 09:30–10:15 on 2027-07-14.");
  expect(headline).not.toContain("Booked");
  expect(
    within(screen.getByRole("group", { name: "Booking made" })).queryByText("confirmed"),
  ).toBeNull();
});

test("the focused outcome draws a focus outline", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(resolve(import.meta.dirname, "../src/app.css"), "utf8");
  document.head.append(style);
  const rules = Array.from(style.sheet?.cssRules ?? []).flatMap((rule) =>
    rule instanceof CSSStyleRule &&
    rule.selectorText.split(",").some((selector) => selector.trim() === ".outcome:focus")
      ? [rule]
      : [],
  );
  style.remove();

  const outline = rules.reduce(
    (current, rule) => ({
      style: rule.style.getPropertyValue("outline-style") || current.style,
      width: rule.style.getPropertyValue("outline-width") || current.width,
    }),
    { style: "none", width: "0" },
  );
  expect(outline.style).toBe("solid");
  expect(outline.width).not.toBe("0");
});

test("the outcome scrolls in with room for its whole focus outline", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(resolve(import.meta.dirname, "../src/app.css"), "utf8");
  document.head.append(style);
  const outcome = document.createElement("div");
  outcome.className = "outcome";
  outcome.tabIndex = -1;
  document.body.append(outcome);
  outcome.focus();
  const computed = getComputedStyle(outcome);
  const pixels = (value: string) => Number.parseFloat(value);
  const outlineReach = pixels(computed.outlineOffset) + pixels(computed.outlineWidth);
  const margins = [
    computed.getPropertyValue("scroll-margin-top"),
    computed.getPropertyValue("scroll-margin-bottom"),
  ].map(pixels);
  outcome.remove();
  style.remove();

  expect(outlineReach).toBeGreaterThan(0);
  for (const margin of margins) expect(margin).toBeGreaterThanOrEqual(outlineReach);
});

test("a kept key is resent with the staff member it was first sent with", async () => {
  const retry = heldAnswer();
  server.use(
    answerInOrder([
      networkError(),
      networkError(),
      retry.respond,
      () => problemResponse(409, "SLOT_UNAVAILABLE", { reason: "taken" }),
    ]),
  );
  renderApp();
  await fillValidBooking();
  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(UNCONFIRMED);
  });

  fireEvent.change(staffPicker(), { target: { value: SAM.id } });
  await waitForIdle();
  submitBooking();

  await waitFor(() => {
    expect(api.bookings).toHaveLength(3);
  });
  expect((await bookingAnnouncement()).textContent).toBe("Booking… retrying as Riley.");
  expect(api.bookings[2]).toMatchObject({ key: api.bookings[0].key, staff: RILEY.id });

  retry.answer(problemResponse(409, "SLOT_UNAVAILABLE", { reason: "taken" }));
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain("taken by another booking");
  });
  submitBooking();
  await waitFor(() => {
    expect(api.bookings).toHaveLength(4);
  });
  expect(api.bookings[3].staff).toBe(SAM.id);
  expect(api.bookings[3].key).not.toBe(api.bookings[0].key);
});

test("the automatic resend names the staff member it is sent as", async () => {
  const resend = heldAnswer();
  server.use(answerInOrder([noAnswer(), resend.respond]));
  renderApp(NO_ANSWER_WINDOW_MS);
  await fillValidBooking();

  submitBooking();

  expect((await bookingAnnouncement()).textContent).toBe("Booking…");
  await waitFor(() => {
    expect(api.bookings).toHaveLength(2);
  });
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toBe(RESENDING);
  });
  resend.answer(created()());
  await screen.findByRole("group", { name: "Booking made" });
});

test("a hint names who a kept key will be retried as once the picker differs", async () => {
  server.use(answerInOrder([networkError(), networkError()]));
  const hint =
    "The unconfirmed earlier attempt will be retried as Riley. Change the form to start a new booking as Sam.";
  renderApp();
  await fillValidBooking();
  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(UNCONFIRMED);
  });
  expect(screen.queryByText(hint)).toBeNull();

  fireEvent.change(staffPicker(), { target: { value: SAM.id } });
  expect(await screen.findByText(hint)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Book" }).getAttribute("aria-describedby")).toBe(
    screen.getByText(hint).id,
  );

  fireEvent.change(staffPicker(), { target: { value: RILEY.id } });
  await waitFor(() => {
    expect(screen.queryByText(hint)).toBeNull();
  });
  fireEvent.change(staffPicker(), { target: { value: SAM.id } });
  expect(await screen.findByText(hint)).toBeTruthy();

  fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "020 7946 0000" } });
  expect(screen.queryByText(hint)).toBeNull();
  fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "" } });
  expect(screen.queryByText(hint)).toBeNull();
});

test("the retry hint goes once the kept key gets a final answer", async () => {
  server.use(
    answerInOrder([
      networkError(),
      networkError(),
      () => problemResponse(409, "SLOT_UNAVAILABLE", { reason: "taken" }),
    ]),
  );
  const hint =
    "The unconfirmed earlier attempt will be retried as Riley. Change the form to start a new booking as Sam.";
  renderApp();
  await fillValidBooking();
  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain(UNCONFIRMED);
  });
  fireEvent.change(staffPicker(), { target: { value: SAM.id } });
  expect(await screen.findByText(hint)).toBeTruthy();

  submitBooking();
  await waitFor(async () => {
    expect((await bookingAnnouncement()).textContent).toContain("taken by another booking");
  });

  expect(api.bookings[2]).toMatchObject({ key: api.bookings[0].key, staff: RILEY.id });
  expect(screen.queryByText(hint)).toBeNull();
});
