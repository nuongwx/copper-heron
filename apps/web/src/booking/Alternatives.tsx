import type { RefusalReason, SlotUnavailableProblem } from "@app/contract";
import { useId } from "react";
import { clockOf, datePartOf, dayLabelOf } from "../time/local-values.js";

export type Alternative = NonNullable<SlotUnavailableProblem["alternatives"]>[number];

const reasonWords: Record<RefusalReason, string> = {
  no_bay: "No bay that can do this work is free at that time.",
  no_technician: "No technician with the right skill is free at that time.",
  vehicle_busy: "This vehicle already has an appointment at that time.",
  taken: "That time was taken by another booking a moment ago.",
};

export function refusalText(reason: RefusalReason): string {
  return reasonWords[reason];
}

interface AlternativesProps {
  alternatives: readonly Alternative[] | null;
  date: string;
  disabled: boolean;
  onPick: (localStart: string) => void;
}

function labelOf(localStart: string, date: string): string {
  return datePartOf(localStart) === date
    ? clockOf(localStart)
    : `${dayLabelOf(datePartOf(localStart))} ${clockOf(localStart)}`;
}

export function Alternatives({ alternatives, date, disabled, onPick }: AlternativesProps) {
  const headingId = useId();

  if (alternatives === null) {
    return (
      <p className="hint">
        Tick &ldquo;Suggest other times&rdquo; to see free times nearby with the next attempt.
      </p>
    );
  }
  if (alternatives.length === 0) {
    return <p className="hint">No other free times within 7 days.</p>;
  }
  return (
    <div className="alternatives" role="group" aria-labelledby={headingId}>
      <h3 id={headingId}>Other free times</h3>
      <p className="hint">Choosing one books it straight away.</p>
      <ul className="chip-list">
        {alternatives.map((alternative) => (
          <li key={alternative.localStart}>
            <button
              type="button"
              className="chip"
              disabled={disabled}
              title={`${String(alternative.capacity)} free`}
              onClick={() => {
                onPick(alternative.localStart);
              }}
            >
              {labelOf(alternative.localStart, date)}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
