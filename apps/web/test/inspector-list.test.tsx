import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { InspectorList } from "../src/debug/InspectorList.js";
import { inspectorStore, type InspectorEntry } from "../src/debug/inspector-store.js";

afterEach(() => {
  cleanup();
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

function record(path: string): void {
  act(() => {
    inspectorStore.record(entryFor(path));
  });
}

function scrollableList(): { list: HTMLElement; moveTo: (offset: number) => void } {
  const list = screen.getByRole("list", { name: "Requests" });
  let offset = 0;
  Object.defineProperty(list, "scrollTop", {
    configurable: true,
    get: () => offset,
    set: (next: number) => {
      offset = next;
    },
  });
  return {
    list,
    moveTo: (next) => {
      offset = next;
    },
  };
}

function newRequestsCue(): HTMLElement | null {
  return screen.queryByRole("button", { name: "New requests" });
}

test("a new row while the list is at the top keeps the list at the top", () => {
  render(<InspectorList />);
  record("/api/1");
  record("/api/2");
  const { list, moveTo } = scrollableList();
  fireEvent.scroll(list);

  moveTo(52);
  record("/api/3");

  expect(list.scrollTop).toBe(0);
  expect(newRequestsCue()).toBeNull();
  expect(screen.getAllByRole("listitem")[0].textContent).toContain("/api/3");
});

test("a new row while scrolled away shows a cue that returns to the top and clears", () => {
  render(<InspectorList />);
  record("/api/1");
  record("/api/2");
  const { list, moveTo } = scrollableList();
  moveTo(120);
  fireEvent.scroll(list);

  record("/api/3");

  expect(list.scrollTop).toBe(120);
  const cue = newRequestsCue();
  expect(cue).not.toBeNull();
  if (cue !== null) fireEvent.click(cue);
  expect(list.scrollTop).toBe(0);
  expect(newRequestsCue()).toBeNull();
});

test("activating the cue moves focus to the request list", () => {
  render(<InspectorList />);
  record("/api/1");
  const { list, moveTo } = scrollableList();
  moveTo(120);
  fireEvent.scroll(list);
  record("/api/2");
  const cue = screen.getByRole("button", { name: "New requests" });
  cue.focus();
  expect(document.activeElement).toBe(cue);

  fireEvent.click(cue);

  expect(newRequestsCue()).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("list", { name: "Requests" }));
});

test("scrolling back to the top or clearing the list removes the cue", () => {
  render(<InspectorList />);
  record("/api/1");
  const { list, moveTo } = scrollableList();
  moveTo(80);
  fireEvent.scroll(list);
  record("/api/2");
  expect(newRequestsCue()).not.toBeNull();

  moveTo(0);
  fireEvent.scroll(list);
  expect(newRequestsCue()).toBeNull();

  moveTo(80);
  fireEvent.scroll(list);
  record("/api/3");
  expect(newRequestsCue()).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(newRequestsCue()).toBeNull();
});
