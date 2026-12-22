import { Problem } from "@app/contract";
import type { ZodType } from "zod";
import { inspectorStore } from "../debug/inspector-store.js";
import { staffStore } from "../staff/staff-store.js";
import { parseServerTiming, type TimingMetric } from "./server-timing.js";

export const DEFAULT_TIMEOUT_MS = 10_000;

const NO_ANSWER = 0;

export interface ApiRequest<T> {
  method: "GET" | "POST";
  path: string;
  schema: ZodType<T>;
  body?: unknown;
  idempotencyKey?: string;
  staffId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ApiResult<T> =
  | { ok: true; status: number; requestId: string | null; data: T }
  | { ok: false; status: number; requestId: string | null; problem: Problem | null };

type JsonBody = { readable: true; value: unknown } | { readable: false };

interface Answer {
  status: number;
  requestId: string | null;
  serverTiming: TimingMetric[];
  problem: Problem | null;
  problemBody: string | null;
  body: JsonBody;
}

const unreadable: JsonBody = { readable: false };

const unanswered: Answer = {
  status: NO_ANSWER,
  requestId: null,
  serverTiming: [],
  problem: null,
  problemBody: null,
  body: unreadable,
};

function headersFor(req: ApiRequest<unknown>): Headers {
  const headers = new Headers({
    accept: "application/json, application/problem+json",
    "x-dev-staff-id": req.staffId ?? staffStore.getSnapshot(),
  });
  if (req.body !== undefined) headers.set("content-type", "application/json");
  if (req.idempotencyKey !== undefined) headers.set("idempotency-key", req.idempotencyKey);
  return headers;
}

function isProblemResponse(response: Response): boolean {
  return response.headers.get("content-type")?.startsWith("application/problem") === true;
}

function jsonOf(text: string): JsonBody {
  try {
    const value: unknown = JSON.parse(text);
    return { readable: true, value };
  } catch {
    return unreadable;
  }
}

function problemOf(response: Response, body: JsonBody): Problem | null {
  if (response.ok || !isProblemResponse(response) || !body.readable) return null;
  const parsed = Problem.safeParse(body.value);
  return parsed.success ? parsed.data : null;
}

function problemBodyOf(response: Response, text: string, body: JsonBody): string | null {
  if (!isProblemResponse(response)) return null;
  return body.readable ? JSON.stringify(body.value, null, 2) : text;
}

async function answerOf(response: Response): Promise<Answer> {
  const text = await response.text();
  const body = jsonOf(text);
  return {
    status: response.status,
    requestId: response.headers.get("x-request-id"),
    serverTiming: parseServerTiming(response.headers.get("server-timing")),
    problem: problemOf(response, body),
    problemBody: problemBodyOf(response, text, body),
    body,
  };
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

async function exchange(req: ApiRequest<unknown>): Promise<Answer> {
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
  };
  const timer = setTimeout(abort, req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (req.signal?.aborted === true) abort();
  req.signal?.addEventListener("abort", abort);
  let response: Response | null = null;
  try {
    response = await fetch(req.path, {
      method: req.method,
      headers: headersFor(req),
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: controller.signal,
    });
    return await answerOf(response);
  } catch {
    return { ...unanswered, requestId: response?.headers.get("x-request-id") ?? null };
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener("abort", abort);
  }
}

export async function apiFetch<T>(req: ApiRequest<T>): Promise<ApiResult<T>> {
  const started = performance.now();
  const answer = await exchange(req);
  inspectorStore.record({
    method: req.method,
    path: req.path,
    status: answer.status,
    requestId: answer.requestId,
    durationMs: performance.now() - started,
    serverTiming: answer.serverTiming,
    problem: answer.problem,
    problemBody: answer.problemBody,
    startedAt: performance.timeOrigin + started,
  });
  if (isSuccess(answer.status) && answer.body.readable) {
    const parsed = req.schema.safeParse(answer.body.value);
    if (parsed.success) {
      return { ok: true, status: answer.status, requestId: answer.requestId, data: parsed.data };
    }
  }
  return { ok: false, status: answer.status, requestId: answer.requestId, problem: answer.problem };
}
