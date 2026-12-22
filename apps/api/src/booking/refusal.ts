import type { RefusalReason } from "@app/contract";
import type { FreeResources } from "./day-model.js";

export const refusalDetails: Record<RefusalReason, string> = {
  no_bay: "No suitable bay is free at this time.",
  no_technician: "No qualified technician is free at this time.",
  vehicle_busy: "This vehicle already has an appointment that overlaps this time.",
  taken: "Another booking took the last free bay and technician for this time.",
};

export function classifyRefusal(free: FreeResources | null, vehicleBusy: boolean): RefusalReason {
  if (vehicleBusy) return "vehicle_busy";
  if (free === null || free.bays.length === 0) return "no_bay";
  if (free.technicians.length === 0) return "no_technician";
  return "taken";
}
