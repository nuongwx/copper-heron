import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, {
  type FastifyInstance,
  type FastifyPluginCallback,
  type onRequestHookHandler,
} from "fastify";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { Kysely } from "kysely";
import type { DestinationStream } from "pino";
import type { Config } from "./config.js";
import type { Database } from "./db/schema.js";
import {
  registerProblemHandlers,
  sendFrameworkError,
  sendNotFound,
  serializeError,
} from "./http/error-handler.js";
import { genReqId } from "./http/request-id.js";
import { serializeRequest } from "./http/request-log.js";
import { registerServerTiming } from "./http/server-timing.js";
import { registerStandInStaff, type StaffDirectory } from "./http/stand-in-staff.js";
import { registerAppointmentRoutes } from "./routes/appointments.js";
import { registerAvailabilityRoutes } from "./routes/availability.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerReferenceRoutes } from "./routes/reference.js";
import type { Clock } from "./time/clock.js";

export interface AppDeps {
  config: Config;
  db: Kysely<Database> | null;
  clock: Clock;
  random: () => number;
  staffDirectory: StaffDirectory;
  logStream?: DestinationStream;
}

const BODY_LIMIT_BYTES = 16 * 1024;

const exposeRequestId: onRequestHookHandler = (request, reply, done) => {
  reply.header("x-request-id", request.id);
  done();
};

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config } = deps;
  const app = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    genReqId,
    frameworkErrors: sendFrameworkError,
    logger: {
      level: config.logLevel,
      stream: deps.logStream,
      serializers: { req: serializeRequest, err: serializeError },
      redact: [
        "req.headers.cookie",
        "req.headers.authorization",
        "req.body.contact",
        "req.body.vehicle",
        "res.body",
      ],
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook("onRequest", exposeRequestId);
  registerServerTiming(app, config.serverTiming);
  registerProblemHandlers(app, deps.random);
  await registerStandInStaff(app, deps.staffDirectory, config.devStandInAuth, sendNotFound);

  await app.register(swagger, {
    openapi: { info: { title: "Booking scheduler API", version: "0.0.0" } },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  registerHealthRoutes(app, deps.db);

  if (config.webDist !== null) {
    await app.register(fastifyStatic, { root: config.webDist, wildcard: false });
  }

  const { db } = deps;
  if (db !== null) {
    const apiRoutes: FastifyPluginCallback = (api, _opts, done) => {
      registerReferenceRoutes(api, db);
      registerAvailabilityRoutes(api, db, deps.clock);
      registerAppointmentRoutes(api, { db, clock: deps.clock, config, random: deps.random });
      done();
    };
    await app.register(apiRoutes, { prefix: "/api" });
  }

  return app;
}
