import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { problem } from "./problem.js";

export interface StaffMember {
  id: string;
  dealerGroupId: string;
  displayName: string;
  dealershipIds: string[];
}

export interface StaffDirectory {
  find(staffId: string): Promise<StaffMember | null>;
}

declare module "fastify" {
  interface FastifyRequest {
    staff: StaffMember;
  }
}

const staffIdSchema = z.guid();

export function registerStandInStaff(
  app: FastifyInstance,
  directory: StaffDirectory,
  enabled: boolean,
): void {
  app.decorateRequest("staff", undefined as unknown as StaffMember);
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    const header = request.headers["x-dev-staff-id"];
    const parsed = enabled ? staffIdSchema.safeParse(header) : null;
    const staff = parsed?.success ? await directory.find(parsed.data) : null;
    if (!staff) throw problem("AUTH_REQUIRED", "Staff identity is required");
    request.staff = staff;
    request.log = request.log.child({ staffId: staff.id });
    reply.log = request.log;
  });
}
