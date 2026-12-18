import type { FastifyInstance } from "fastify";
import { currentTimings, runWithTimings } from "./timing-context.js";

export function registerServerTiming(app: FastifyInstance, enabled: boolean): void {
  app.addHook("onRequest", (_request, _reply, done) => {
    runWithTimings(done);
  });
  if (!enabled) return;
  app.addHook("onSend", (_request, reply, payload, done) => {
    const { dbMs, lockMs } = currentTimings();
    reply.header("server-timing", `db;dur=${dbMs.toFixed(1)}, lock;dur=${lockMs.toFixed(1)}`);
    done(null, payload);
  });
}
