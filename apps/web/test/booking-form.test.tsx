import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { inspectorStore } from "../src/debug/inspector-store.js";
import {
  appointmentAt,
  bookingForm,
  BOOKING_DATE,
  createFakeApi,
  expectedBody,
  fillValidBooking,
  formControls,
  inputByLabel,
  installScrollSpy,
  OIL,
  problemResponse,
  recordBooking,
  referenceHandlers,
  renderApp,
  submitBooking,
  type FakeApi,
} from "./booking-fixtures.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNCONFIRMED = "We could not confirm this booking. Check the board before booking again.";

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
        { localStart: "2027-01-15T09:00", capacity: 1 },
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
  ).toEqual(["10:00", "10:15", "2027-01-15 09:00"]);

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
  renderApp(50);
  await fillValidBooking();

  submitBooking();

  await screen.findByRole("group", { name: "Booking made" });
  expect(api.bookings).toHaveLength(2);
  expect(api.bookings[1].key).toBe(api.bookings[0].key);
  expect(api.bookings[1].body).toEqual(api.bookings[0].body);
});

test("second failure returns to the form and refreshes the board", async () => {
  server.use(answerInOrder([networkError(), networkError()]));
  renderApp(50);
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
  renderApp(50);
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
    answerInOrder([slotUnavailable([]), () => problemResponse(422, "OUTSIDE_HOURS"), created()]),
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
      "The appointment does not fit inside the opening hours.",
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

test("a free start fills the time", async () => {
  renderApp();
  await fillValidBooking("");
  const picks = await screen.findByRole("group", { name: "Free starts" });

  fireEvent.click(await within(picks).findByRole("button", { name: "10:00" }));

  expect(inputByLabel("Start time").value).toBe("10:00");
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
      () => problemResponse(422, "OUTSIDE_HOURS"),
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
