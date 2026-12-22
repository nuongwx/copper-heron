import { afterEach, expect, test } from "vitest";
import { inspectorStore, type InspectorEntry } from "../src/debug/inspector-store.js";

afterEach(() => {
  inspectorStore.clear();
});

function entryFor(path: string): Omit<InspectorEntry, "id"> {
  return {
    method: "GET",
    path,
    status: 200,
    requestId: null,
    durationMs: 1,
    serverTiming: [],
    problem: null,
    problemBody: null,
    startedAt: 0,
  };
}

test("keeps the newest 200 entries", () => {
  for (let index = 0; index < 205; index += 1) {
    inspectorStore.record(entryFor(`/api/${String(index)}`));
  }

  const entries = inspectorStore.getSnapshot();
  expect(entries).toHaveLength(200);
  expect(entries[0].path).toBe("/api/5");
  expect(entries.at(-1)?.path).toBe("/api/204");
});

test("clear empties the store and tells subscribers", () => {
  let notified = 0;
  const unsubscribe = inspectorStore.subscribe(() => {
    notified += 1;
  });
  inspectorStore.record(entryFor("/api/one"));
  inspectorStore.clear();
  unsubscribe();
  inspectorStore.record(entryFor("/api/two"));

  expect(notified).toBe(2);
  expect(inspectorStore.getSnapshot()).toHaveLength(1);
});
