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

const Operation = z.looseObject({
  responses: z.record(z.string(), ResponseObject),
  security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
  parameters: z.array(z.looseObject({ name: z.string(), in: z.string() })).optional(),
});

const OpenApiDocument = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), Operation)),
  security: z.unknown().optional(),
  components: z.looseObject({
    securitySchemes: z.record(z.string(), z.looseObject({ description: z.string() })).optional(),
  }),
});

type OpenApiDocument = z.infer<typeof OpenApiDocument>;

const expectedProblems: Array<[method: string, path: string, statuses: string[]]> = [
  ["get", "/api/dealerships", ["401", "500", "503"]],
  ["get", "/api/dealerships/{id}/service-types", ["400", "401", "404", "500", "503"]],
  ["get", "/api/dealerships/{id}/availability", ["400", "401", "404", "500", "503"]],
  ["post", "/api/appointments", ["400", "401", "404", "409", "413", "415", "422", "500", "503"]],
  ["get", "/api/appointments", ["400", "401", "404", "500", "503"]],
  ["get", "/api/appointments/{id}", ["400", "401", "404", "500", "503"]],
  [
    "post",
    "/api/appointments/{id}/cancel",
    ["400", "401", "404", "409", "413", "415", "500", "503"],
  ],
];

const PROBLEM_MEDIA_TYPE = "application/problem+json";

const problemMembers = ["type", "title", "status", "detail", "code", "requestId"];

let app: FastifyInstance;
let pool: pg.Pool;
let document: OpenApiDocument;

beforeAll(async () => {
  const config = loadConfig({
    DATABASE_URL: "postgres://openapi@127.0.0.1:1/openapi",
    REQUEST_HASH_SECRET: "openapi",
    LOG_LEVEL: "silent",
    NODE_ENV: "test",
    DEV_STAND_IN_AUTH: "true",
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

function operationsUnder(prefix: string) {
  return Object.entries(document.paths)
    .filter(([path]) => path.startsWith(prefix))
    .flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]) => ({ path, method, op })),
    );
}

describe("OpenAPI error responses", () => {
  it.each(expectedProblems)("%s %s lists its problem responses", (method, path, statuses) => {
    const responses = operation(method, path).responses;
    expect(Object.keys(responses), `${method} ${path}`).toEqual(expect.arrayContaining(statuses));
    for (const status of statuses) {
      const schema = entry(entry(responses, status)?.content, PROBLEM_MEDIA_TYPE)?.schema;
      expect(schema, `${method} ${path} ${status}`).toBeDefined();
      for (const required of requiredMembers(schema)) {
        expect(required, `${method} ${path} ${status}`).toEqual(
          expect.arrayContaining(problemMembers),
        );
      }
    }
  });

  it("labels every error response application/problem+json and nothing else", () => {
    const errorEntries = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods).flatMap(([method, op]) =>
        Object.entries(op.responses)
          .filter(([status]) => Number(status) >= 400)
          .map(([status, response]) => ({
            where: `${method} ${path} ${status}`,
            mediaTypes: Object.keys(response.content ?? {}),
          })),
      ),
    );
    expect(errorEntries.length).toBeGreaterThan(0);
    for (const { where, mediaTypes } of errorEntries) {
      expect(mediaTypes, where).toEqual([PROBLEM_MEDIA_TYPE]);
    }
  });

  it.each([
    ["post", "/api/appointments"],
    ["post", "/api/appointments/{id}/cancel"],
  ])("%s %s declares body too large, unsupported media type and internal error", (method, path) => {
    expect(Object.keys(operation(method, path).responses)).toEqual(
      expect.arrayContaining(["413", "415", "500"]),
    );
  });

  it("lists 401 on every /api operation", () => {
    const apiOperations = operationsUnder("/api/");
    expect(apiOperations.length).toBe(expectedProblems.length);
    for (const { path, method, op } of apiOperations) {
      expect(Object.keys(op.responses), `${method} ${path}`).toContain("401");
    }
  });
});

describe("the development stand-in staff header", () => {
  const STAFF_HEADER = "x-dev-staff-id";
  const requirement = [{ standInStaff: [] }];

  it("is declared as a header key that says it is a development stand-in", () => {
    const scheme = entry(document.components.securitySchemes, "standInStaff");
    expect(scheme).toMatchObject({ type: "apiKey", in: "header", name: STAFF_HEADER });
    expect(scheme?.description).toMatch(/development stand-in/i);
  });

  it("is required by every /api operation", () => {
    const apiOperations = operationsUnder("/api/");
    expect(apiOperations.length).toBe(expectedProblems.length);
    for (const { path, method, op } of apiOperations) {
      expect(op.security, `${method} ${path}`).toEqual(requirement);
    }
  });

  it("is not asked for by /health and /ready", () => {
    expect(document.security).toBeUndefined();
    for (const path of ["/health", "/ready"]) {
      const { security, parameters } = operation("get", path);
      expect(security, path).toBeUndefined();
      expect(parameters, path).toBeUndefined();
    }
  });

  it.each(expectedProblems)(
    "%s %s answers 401 and not 400 without a usable header",
    async (method, path) => {
      const request = { method: method === "get" ? "GET" : "POST", url: path } as const;
      const missing = await app.inject(request);
      const malformed = await app.inject({ ...request, headers: { [STAFF_HEADER]: "not-an-id" } });
      expect([missing.statusCode, malformed.statusCode]).toEqual([401, 401]);
    },
  );
});
