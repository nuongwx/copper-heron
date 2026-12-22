import type { FastifyDynamicSwaggerOptions } from "@fastify/swagger";
import { jsonSchemaTransform } from "fastify-type-provider-zod";
import { RILEY_ID } from "../seed/fixtures.js";
import { isApiRoute, STAND_IN_STAFF_HEADER } from "./stand-in-staff.js";

export const openApiOptions: FastifyDynamicSwaggerOptions = {
  openapi: {
    info: { title: "Booking scheduler API", version: "0.0.0" },
    components: {
      securitySchemes: {
        standInStaff: {
          type: "apiKey",
          in: "header",
          name: STAND_IN_STAFF_HEADER,
          description: `Development stand-in for staff sign-in, which is not built yet. Send the id of a seeded staff member, for example ${RILEY_ID}. The API accepts it only in development and test, with DEV_STAND_IN_AUTH=true.`,
        },
      },
    },
  },
  transform(route) {
    const { schema, url } = jsonSchemaTransform(route);
    if (!isApiRoute(url)) return { schema, url };
    return { schema: { ...schema, security: [{ standInStaff: [] }] }, url };
  },
};
