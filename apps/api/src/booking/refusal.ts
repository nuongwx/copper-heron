import type { RefusalReason } from "@app/contract";
import type { FreeResources } from "./day-model.js";

export function classifyRefusal(free: FreeResources | null, vehicleBusy: boolean): RefusalReason {
  if (vehicleBusy) return "vehicle_busy";
  if (free === null || free.bays.length === 0) return "no_bay";
  if (free.technicians.length === 0) return "no_technician";
  return "taken";
}
