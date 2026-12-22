import {
  Appointment,
  Availability,
  DayBoard,
  Dealership,
  LocalDate,
  ServiceType,
} from "@app/contract";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { apiFetch, type ApiRequest } from "./client.js";

export class LoadError extends Error {
  readonly status: number;

  constructor(path: string, status: number) {
    super(`${path} answered ${status === 0 ? "nothing" : String(status)}`);
    this.status = status;
  }
}

async function load<T>(req: ApiRequest<T>): Promise<T> {
  const result = await apiFetch(req);
  if (result.ok) return result.data;
  throw new LoadError(req.path, result.status);
}

const Dealerships = z.array(Dealership);
const ServiceTypes = z.array(ServiceType);

export function isLocalDate(value: string): boolean {
  return LocalDate.safeParse(value).success;
}

const DEALERSHIPS = "dealerships";
const APPOINTMENT = "appointment";
const DEALERSHIP_SCOPED: ReadonlySet<unknown> = new Set([
  "service-types",
  "availability",
  "day-board",
]);

export function dealershipsQuery(staffId: string) {
  return queryOptions({
    queryKey: [DEALERSHIPS, staffId],
    queryFn: () => load({ method: "GET", path: "/api/dealerships", schema: Dealerships, staffId }),
    staleTime: Infinity,
  });
}

export function isDealershipList(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === DEALERSHIPS;
}

export function isAppointment(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === APPOINTMENT;
}

export function dealershipOfQuery(queryKey: readonly unknown[]): string | null {
  const scoped = queryKey[1];
  return DEALERSHIP_SCOPED.has(queryKey[0]) && typeof scoped === "string" ? scoped : null;
}

export function serviceTypesQuery(dealershipId: string) {
  return queryOptions({
    queryKey: ["service-types", dealershipId],
    queryFn: () =>
      load({
        method: "GET",
        path: `/api/dealerships/${encodeURIComponent(dealershipId)}/service-types`,
        schema: ServiceTypes,
      }),
  });
}

export function availabilityQuery(dealershipId: string, serviceTypeId: string, date: string) {
  const search = new URLSearchParams({ serviceTypeId, date });
  return queryOptions({
    queryKey: ["availability", dealershipId, serviceTypeId, date],
    queryFn: () =>
      load({
        method: "GET",
        path: `/api/dealerships/${encodeURIComponent(dealershipId)}/availability?${search.toString()}`,
        schema: Availability,
      }),
  });
}

export function dayBoardQuery(dealershipId: string, date: string) {
  const search = new URLSearchParams({ dealershipId, date });
  return queryOptions({
    queryKey: ["day-board", dealershipId, date],
    queryFn: () =>
      load({ method: "GET", path: `/api/appointments?${search.toString()}`, schema: DayBoard }),
  });
}

export function appointmentQuery(appointmentId: string) {
  return queryOptions({
    queryKey: [APPOINTMENT, appointmentId],
    queryFn: () =>
      load({
        method: "GET",
        path: `/api/appointments/${encodeURIComponent(appointmentId)}`,
        schema: Appointment,
      }),
  });
}

export function refreshBookings(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["day-board"] });
  void queryClient.invalidateQueries({ queryKey: ["availability"] });
}

export function loadFailure(error: Error): string {
  if (error instanceof LoadError && error.status === 0) return "No answer from the server.";
  if (error instanceof LoadError) return `The server answered ${String(error.status)}.`;
  return error.message;
}
