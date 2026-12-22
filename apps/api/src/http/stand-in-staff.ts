import type {
  FastifyInstance,
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  RouteHandlerMethod,
} from "fastify";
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
const apiPrefix = "/api";

export const STAND_IN_STAFF_HEADER = "x-dev-staff-id";

export function isApiRoute(routeUrl: string | undefined): boolean {
  return routeUrl === apiPrefix || routeUrl?.startsWith(`${apiPrefix}/`) === true;
}

export async function registerStandInStaff(
  app: FastifyInstance,
  directory: StaffDirectory,
  enabled: boolean,
  apiNotFound: RouteHandlerMethod,
): Promise<void> {
  const requireStaff = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const header = request.headers[STAND_IN_STAFF_HEADER];
    const parsed = enabled ? staffIdSchema.safeParse(header) : null;
    const staff = parsed?.success ? await directory.find(parsed.data) : null;
    if (!staff) throw problem("AUTH_REQUIRED", "Staff identity is required");
    request.staff = staff;
    request.log = request.log.child({ staffId: staff.id });
    reply.log = request.log;
  };

  app.decorateRequest("staff");
  const requireStaffOnApiRoutes = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    if (isApiRoute(request.routeOptions.url)) await requireStaff(request, reply);
  };
  const standInStaffApiScope: FastifyPluginCallback = (api, _opts, done) => {
    api.addHook("onRequest", requireStaff);
    api.setNotFoundHandler(apiNotFound);
    done();
  };

  app.addHook("onRequest", requireStaffOnApiRoutes);
  await app.register(standInStaffApiScope, { prefix: apiPrefix });
}
