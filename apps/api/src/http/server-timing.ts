import type { FastifyInstance, onRequestHookHandler, onSendHookHandler } from "fastify";
import { currentTimings, runWithTimings } from "./timing-context.js";

const startServerTiming: onRequestHookHandler = (_request, _reply, done) => {
  runWithTimings(done);
};

const writeServerTiming: onSendHookHandler = (_request, reply, payload, done) => {
  const { dbMs, lockMs } = currentTimings();
  reply.header("server-timing", `db;dur=${dbMs.toFixed(1)}, lock;dur=${lockMs.toFixed(1)}`);
  done(null, payload);
};

export function registerServerTiming(app: FastifyInstance, enabled: boolean): void {
  app.addHook("onRequest", startServerTiming);
  if (!enabled) return;
  app.addHook("onSend", writeServerTiming);
}
