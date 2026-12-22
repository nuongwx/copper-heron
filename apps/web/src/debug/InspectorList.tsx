import { useId, useLayoutEffect, useRef, useState } from "react";
import type { TimingMetric } from "../api/server-timing.js";
import { inspectorStore, useInspectorEntries, type InspectorEntry } from "./inspector-store.js";

const SHOWN_METRICS = ["db", "lock"];
const TOP_TOLERANCE_PX = 4;

type CopyState = "idle" | "copied" | "failed";

const copyLabels: Record<CopyState, string> = {
  idle: "Copy",
  copied: "Copied",
  failed: "Copy failed",
};

function statusText(status: number): string {
  return status === 0 ? "no answer" : String(status);
}

function statusTone(status: number): string {
  if (status >= 200 && status < 300) return "ok";
  if (status === 0 || status >= 500) return "fault";
  return "refused";
}

function barPercent(metric: TimingMetric, scaleMs: number): number {
  if (scaleMs <= 0) return 0;
  return Math.min(100, (metric.durMs / scaleMs) * 100);
}

interface CopyButtonProps {
  value: string;
}

function CopyButton({ value }: CopyButtonProps) {
  const [copyState, setCopyState] = useState<CopyState>("idle");

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }

  return (
    <button
      type="button"
      className="quiet copy"
      aria-label={`Copy request ID ${value}`}
      onClick={() => {
        void copy();
      }}
    >
      {copyLabels[copyState]}
    </button>
  );
}

interface InspectorRowProps {
  entry: InspectorEntry;
}

function InspectorRow({ entry }: InspectorRowProps) {
  const metrics = SHOWN_METRICS.flatMap(
    (name) => entry.serverTiming.find((metric) => metric.name === name) ?? [],
  );
  const scaleMs = Math.max(entry.durationMs, ...metrics.map((metric) => metric.durMs));

  return (
    <li className="inspector-row">
      <div className="inspector-line">
        <span className="inspector-method">{entry.method}</span>
        <span className="inspector-path">{entry.path}</span>
        <span className={`inspector-status ${statusTone(entry.status)}`}>
          {statusText(entry.status)}
        </span>
        <span className="inspector-duration">{`${entry.durationMs.toFixed(0)} ms`}</span>
      </div>
      <div className="inspector-id">
        {entry.requestId === null ? (
          <span className="hint">No request ID</span>
        ) : (
          <>
            <code>{entry.requestId}</code>
            <CopyButton value={entry.requestId} />
          </>
        )}
      </div>
      {metrics.length === 0 ? (
        <p className="hint">No Server-Timing header.</p>
      ) : (
        <div className="timings">
          {metrics.map((metric) => (
            <div className="timing" key={metric.name}>
              <span className="timing-label">{`${metric.name} ${String(metric.durMs)} ms`}</span>
              <span className="timing-track" aria-hidden="true">
                <span
                  className={`timing-bar ${metric.name}`}
                  style={{ width: `${String(barPercent(metric, scaleMs))}%` }}
                />
              </span>
            </div>
          ))}
        </div>
      )}
      {entry.problemBody !== null && (
        <details className="inspector-body">
          <summary>Error body</summary>
          <pre tabIndex={0} role="group" aria-label={`Error body of ${entry.method} ${entry.path}`}>
            {entry.problemBody}
          </pre>
        </details>
      )}
    </li>
  );
}

function isAtTop(list: HTMLElement): boolean {
  return list.scrollTop <= TOP_TOLERANCE_PX;
}

export function InspectorList() {
  const entries = useInspectorEntries();
  const headingId = useId();
  const newestFirst = [...entries].reverse();
  const newestId = entries.at(-1)?.id ?? null;
  const listRef = useRef<HTMLOListElement>(null);
  const atTopRef = useRef(true);
  const seenNewestRef = useRef(newestId);
  const [unseen, setUnseen] = useState(false);

  useLayoutEffect(() => {
    const list = listRef.current;
    const arrived = newestId !== null && newestId !== seenNewestRef.current;
    seenNewestRef.current = newestId;
    if (newestId === null) {
      setUnseen(false);
      return;
    }
    if (!arrived || list === null) return;
    if (atTopRef.current) list.scrollTop = 0;
    else setUnseen(true);
  }, [newestId]);

  function showNewest(): void {
    const list = listRef.current;
    if (list !== null) {
      list.scrollTop = 0;
      list.focus();
    }
    atTopRef.current = true;
    setUnseen(false);
  }

  return (
    <section className="inspector" aria-labelledby={headingId}>
      <div className="inspector-header">
        <h3 id={headingId}>Requests</h3>
        <button
          type="button"
          className="quiet"
          disabled={entries.length === 0}
          onClick={() => {
            inspectorStore.clear();
          }}
        >
          Clear
        </button>
      </div>
      {entries.length === 0 && <p className="hint">No requests yet.</p>}
      {unseen && (
        <button type="button" className="new-requests" onClick={showNewest}>
          New requests
        </button>
      )}
      <ol
        ref={listRef}
        className="inspector-list"
        tabIndex={-1}
        aria-labelledby={headingId}
        onScroll={(event) => {
          const atTop = isAtTop(event.currentTarget);
          atTopRef.current = atTop;
          if (atTop) setUnseen(false);
        }}
      >
        {newestFirst.map((entry) => (
          <InspectorRow key={entry.id} entry={entry} />
        ))}
      </ol>
    </section>
  );
}
