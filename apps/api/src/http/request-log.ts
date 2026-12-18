import type { FastifyRequest } from "fastify";

export function serializeRequest(request: FastifyRequest) {
  return { method: request.method, url: request.url, host: request.host };
}
