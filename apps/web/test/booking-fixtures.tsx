import type { Appointment, DayBoard, Dealership, ServiceType } from "@app/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  type RenderResult,
} from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { expect, vi, type Mock } from "vitest";
import { App } from "../src/App.js";

export const RIVERSIDE: Dealership = {
  id: "20000000-0000-4000-8000-000000000001",
  name: "Riverside",
  timeZone: "Europe/London",
  countryCode: "GB",
  slotMinutes: 15,
};

export const HILLTOP: Dealership = {
  id: "20000000-0000-4000-8000-000000000002",
  name: "Hilltop",
  timeZone: "Europe/London",
  countryCode: "GB",
  slotMinutes: 15,
};

export const DISTRICT_7: Dealership = {
  id: "20000000-0000-4000-8000-000000000003",
  name: "District 7",
  timeZone: "Asia/Ho_Chi_Minh",
  countryCode: "VN",
  slotMinutes: 15,
};

export const OIL: ServiceType = {
  id: "50000000-0000-4000-8000-000000000001",
  code: "OIL",
  name: "Oil change",
  durationMinutes: 30,
};

export const ALIGNMENT: ServiceType = {
  id: "50000000-0000-4000-8000-000000000003",
  code: "ALIGN",
  name: "Wheel alignment",
  durationMinutes: 45,
};

export const BAYS = [
  { id: "60000000-0000-4000-8000-000000000004", name: "Alignment 1" },
  { id: "60000000-0000-4000-8000-000000000001", name: "Lift 1" },
];

export const TECHNICIANS = [
  { id: "70000000-0000-4000-8000-000000000001", displayName: "Ana" },
  { id: "70000000-0000-4000-8000-000000000002", displayName: "Ben" },
];

export const BOOKING_DATE = "2027-07-14";

export function londonInstant(localDateTime: string): string {
  return Temporal.PlainDateTime.from(localDateTime)
    .toZonedDateTime(RIVERSIDE.timeZone)
    .toInstant()
    .toString();
}

export function appointmentAt(
  localStart: string,
  localEnd: string,
  overrides: Partial<Appointment> = {},
): Appointment {
  return {
    id: "a0000000-0000-4000-8000-000000000001",
    dealershipId: RIVERSIDE.id,
    serviceTypeId: ALIGNMENT.id,
    vehicleId: "b0000000-0000-4000-8000-000000000001",
    bay: BAYS[0],
    technician: TECHNICIANS[0],
    localStart,
    localEnd,
    timeZone: RIVERSIDE.timeZone,
    startsAt: londonInstant(localStart),
    endsAt: londonInstant(localEnd),
    status: "confirmed",
    contact: { name: "Jo Bloggs", email: "jo@example.test", phone: null },
    createdAt: "2027-07-10T12:00:00Z",
    ...overrides,
  };
}

export interface BookingCall {
  key: string | null;
  staff: string | null;
  body: unknown;
}

export interface FakeApi {
  bookings: BookingCall[];
  boardDates: string[];
  boardDealerships: string[];
  cancels: { id: string; body: unknown }[];
  appointments: Appointment[];
}

export function createFakeApi(): FakeApi {
  return { bookings: [], boardDates: [], boardDealerships: [], cancels: [], appointments: [] };
}

export interface ReferenceOptions {
  traced?: boolean;
}

export function traceHeaders(serial: number): Record<string, string> {
  return {
    "x-request-id": `req-${String(serial)}`,
    "server-timing": `db;dur=${String(serial)}.5, lock;dur=0.${String(serial)}`,
  };
}

export function referenceHandlers(api: FakeApi, { traced = false }: ReferenceOptions = {}) {
  let served = 0;
  const headers = (): Record<string, string> => {
    served += 1;
    return traced ? traceHeaders(served) : {};
  };
  return [
    http.get("/api/dealerships", () =>
      HttpResponse.json([RIVERSIDE, HILLTOP], { headers: headers() }),
    ),
    http.get("/api/dealerships/:id/service-types", () =>
      HttpResponse.json([OIL, ALIGNMENT], { headers: headers() }),
    ),
    http.get("/api/dealerships/:id/availability", ({ request }) => {
      const url = new URL(request.url);
      return HttpResponse.json(
        {
          dealershipId: RIVERSIDE.id,
          serviceTypeId: url.searchParams.get("serviceTypeId"),
          date: url.searchParams.get("date"),
          timeZone: RIVERSIDE.timeZone,
          starts: [
            { localTime: "09:30", capacity: 1 },
            { localTime: "10:00", capacity: 2 },
          ],
        },
        { headers: headers() },
      );
    }),
    http.get("/api/appointments/:id", ({ params }) => {
      const found = api.appointments.find((appointment) => appointment.id === params.id);
      return found === undefined
        ? problemResponse(404, "NOT_FOUND")
        : HttpResponse.json(found, { headers: headers() });
    }),
    http.get("/api/appointments", ({ request }) => {
      const search = new URL(request.url).searchParams;
      const date = search.get("date") ?? "";
      api.boardDates.push(date);
      api.boardDealerships.push(search.get("dealershipId") ?? "");
      const board: DayBoard = {
        dealershipId: RIVERSIDE.id,
        date,
        timeZone: RIVERSIDE.timeZone,
        bays: BAYS,
        technicians: TECHNICIANS,
        appointments: api.appointments.filter((a) => a.localStart.startsWith(date)),
      };
      return HttpResponse.json(board, { headers: headers() });
    }),
  ];
}

export async function recordBooking(api: FakeApi, request: Request): Promise<void> {
  api.bookings.push({
    key: request.headers.get("idempotency-key"),
    staff: request.headers.get("x-dev-staff-id"),
    body: await request.json(),
  });
}

export function problemResponse(status: number, code: string, extensions: object = {}): Response {
  return new HttpResponse(
    JSON.stringify({
      type: "about:blank",
      title: code,
      status,
      detail: code,
      code,
      requestId: `req-${code}`,
      ...extensions,
    }),
    { status, headers: { "content-type": "application/problem+json; charset=utf-8" } },
  );
}

let renderedClient: QueryClient | null = null;

export async function waitForIdle(): Promise<void> {
  await waitFor(() => {
    expect(renderedClient?.isFetching()).toBe(0);
  });
}

export function cachedAppointmentIds(): unknown[] {
  const queries = renderedClient?.getQueryCache().findAll({ queryKey: ["appointment"] }) ?? [];
  return queries
    .filter((query) => query.state.data !== undefined)
    .map((query) => query.queryKey[1]);
}

export function everythingCached(): string {
  const queries = renderedClient?.getQueryCache().getAll() ?? [];
  return JSON.stringify(queries.map((query) => query.state.data));
}

export function renderApp(bookingTimeoutMs?: number): RenderResult {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  renderedClient = queryClient;
  return render(
    <QueryClientProvider client={queryClient}>
      <App bookingTimeoutMs={bookingTimeoutMs} />
    </QueryClientProvider>,
  );
}

export function bookingForm(): HTMLFormElement {
  const form = screen.getByRole("form", { name: "New booking" });
  if (!(form instanceof HTMLFormElement)) throw new Error("booking form is not a form");
  return form;
}

export function formControls(): (HTMLInputElement | HTMLSelectElement | HTMLButtonElement)[] {
  return [
    ...bookingForm().querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
      "input, select, button",
    ),
  ];
}

export function inputByLabel(label: string): HTMLInputElement {
  const element = screen.getByLabelText(label);
  if (!(element instanceof HTMLInputElement)) throw new Error(`${label} is not an input`);
  return element;
}

export function errorOf(input: HTMLElement): HTMLElement | null {
  const ids = input.getAttribute("aria-describedby")?.split(" ") ?? [];
  const described = ids
    .map((id) => document.getElementById(id))
    .filter((element) => element?.classList.contains("field-error"));
  return described.at(0) ?? null;
}

export function expectInlineError(input: HTMLInputElement, text: string): void {
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const error = errorOf(input);
  expect(error?.textContent).toContain(text);
  expect(input.closest(".field")?.contains(error ?? null)).toBe(true);
}

export function expectNoInlineError(input: HTMLInputElement): void {
  expect(input.getAttribute("aria-invalid")).toBeNull();
  expect(errorOf(input)).toBeNull();
}

export async function fillValidBooking(time = "09:30"): Promise<void> {
  await screen.findByRole("option", { name: "Wheel alignment" });
  fireEvent.change(screen.getByLabelText("Service type"), { target: { value: ALIGNMENT.id } });
  fireEvent.change(screen.getByLabelText("Date"), { target: { value: BOOKING_DATE } });
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: time } });
  fireEvent.change(screen.getByLabelText("Identifier 1 type"), { target: { value: "plate" } });
  fireEvent.change(screen.getByLabelText("Identifier 1 value"), { target: { value: "AB12 CDE" } });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Jo Bloggs" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "jo@example.test" } });
}

export function expectedBody(localTime: string) {
  return {
    dealershipId: RIVERSIDE.id,
    serviceTypeId: ALIGNMENT.id,
    localStart: `${BOOKING_DATE}T${localTime}`,
    vehicle: { identifiers: [{ type: "plate", value: "AB12 CDE" }] },
    contact: { name: "Jo Bloggs", email: "jo@example.test" },
  };
}

export function submitBooking(): void {
  fireEvent.click(screen.getByRole("button", { name: "Book" }));
}

export function installScrollSpy(): Mock<(arg?: boolean | ScrollIntoViewOptions) => void> {
  const spy = vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>();
  Element.prototype.scrollIntoView = spy;
  return spy;
}

export function cancelDialog(): HTMLElement {
  return screen.getByRole("dialog");
}

export function openCancelDialog(
  card: HTMLElement = screen.getByRole("region", { name: "Day board" }),
): HTMLElement {
  fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
  return cancelDialog();
}

export function confirmCancel(reason: string): void {
  fireEvent.change(inputByLabel("Reason for cancelling"), { target: { value: reason } });
  fireEvent.click(within(cancelDialog()).getByRole("button", { name: "Confirm cancel" }));
}
