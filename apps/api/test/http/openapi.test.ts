import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createDb } from "../../src/db/kysely.js";
import { createPool } from "../../src/db/pool.js";
import { testClock } from "../../src/time/clock.js";

const ObjectSchema = z.looseObject({ required: z.array(z.string()).optional() });

const BodySchema = ObjectSchema.extend({ anyOf: z.array(ObjectSchema).optional() });

type BodySchema = z.infer<typeof BodySchema>;

const ResponseObject = z.looseObject({
  content: z.record(z.string(), z.looseObject({ schema: BodySchema })).optional(),
});

const OpenApiDocument = z.looseObject({
  paths: z.record(
    z.string(),
    z.record(z.string(), z.looseObject({ responses: z.record(z.string(), ResponseObject) })),
  ),
});

type OpenApiDocument = z.infer<typeof OpenApiDocument>;

const expectedProblems: Array<[method: string, path: string, statuses: string[]]> = [
  ["get", "/api/dealerships", ["401", "503"]],
  ["get", "/api/dealerships/{id}/service-types", ["400", "401", "404", "503"]],
  ["get", "/api/dealerships/{id}/availability", ["400", "401", "404", "503"]],
  ["post", "/api/appointments", ["400", "401", "404", "409", "422", "503"]],
  ["get", "/api/appointments", ["400", "401", "404", "503"]],
  ["get", "/api/appointments/{id}", ["400", "401", "404", "503"]],
  ["post", "/api/appointments/{id}/cancel", ["400", "401", "404", "409", "503"]],
];

const problemMembers = ["type", "title", "status", "detail", "code", "requestId"];

let app: FastifyInstance;
let pool: pg.Pool;
let document: OpenApiDocument;

beforeAll(async () => {
  const config = loadConfig({
    DATABASE_URL: "postgres://openapi@127.0.0.1:1/openapi",
    REQUEST_HASH_SECRET: "openapi",
    LOG_LEVEL: "silent",
  });
  pool = createPool(config.databaseUrl, { max: 1, connectionTimeoutMillis: 1 });
  app = await buildApp({
    config,
    db: createDb(pool),
    clock: testClock("2026-06-10T09:00:00Z"),
    random: () => 0,
    staffDirectory: { find: () => Promise.resolve(null) },
  });
  await app.ready();
  document = OpenApiDocument.parse(app.swagger());
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

function requiredMembers(schema: BodySchema | undefined): string[][] {
  if (schema === undefined) return [[]];
  return schema.anyOf?.map((branch) => branch.required ?? []) ?? [schema.required ?? []];
}

function entry<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function operation(method: string, path: string) {
  const found = entry(entry(document.paths, path), method);
  if (found === undefined) throw new Error(`${method.toUpperCase()} ${path} is not documented`);
  return found;
}

describe("OpenAPI error responses", () => {
  it.each(expectedProblems)("%s %s lists its problem responses", (method, path, statuses) => {
    const responses = operation(method, path).responses;
    for (const status of statuses) {
      const schema = entry(entry(responses, status)?.content, "application/json")?.schema;
      for (const required of requiredMembers(schema)) {
        expect(required, `${method} ${path} ${status}`).toEqual(
          expect.arrayContaining(problemMembers),
        );
      }
    }
  });

  it("lists 401 on every /api operation", () => {
    const apiOperations = Object.entries(document.paths)
      .filter(([path]) => path.startsWith("/api/"))
      .flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, op]) => ({ path, method, op })),
      );
    expect(apiOperations.length).toBe(expectedProblems.length);
    for (const { path, method, op } of apiOperations) {
      expect(Object.keys(op.responses), `${method} ${path}`).toContain("401");
    }
  });
});
