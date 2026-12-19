import { Problem } from "@app/contract";
import type { z } from "zod";

export function problemResponse<T extends z.ZodType>(schema: T) {
  return { content: { "application/problem+json": { schema } } };
}

const problemContent = problemResponse(Problem);

export const gateProblems = { 401: problemContent, 500: problemContent, 503: problemContent };

export const lookupProblems = { ...gateProblems, 400: problemContent, 404: problemContent };

export const bodyProblems = { 413: problemContent, 415: problemContent };
