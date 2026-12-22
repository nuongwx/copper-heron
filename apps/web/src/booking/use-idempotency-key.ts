import { useCallback, useEffect, useRef, useState } from "react";

interface HeldKey {
  fingerprint: string;
  key: string;
  staffId: string;
}

export interface KeyedAttempt {
  key: string;
  staffId: string;
  kept: boolean;
}

export interface IdempotencyKey {
  keyFor: (formState: unknown, currentStaffId: string) => KeyedAttempt;
  settle: (status: number) => void;
  keptStaffId: string | null;
}

const NO_ANSWER = 0;
const FIRST_SERVER_ERROR = 500;

export function keepsKey(status: number): boolean {
  return status === NO_ANSWER || status >= FIRST_SERVER_ERROR;
}

export function useIdempotencyKey(formState: unknown): IdempotencyKey {
  const fingerprint = JSON.stringify(formState);
  const held = useRef<HeldKey | null>(null);
  const [shown, setShown] = useState<HeldKey | null>(null);

  const hold = useCallback((next: HeldKey | null): void => {
    held.current = next;
    setShown(next);
  }, []);

  useEffect(() => {
    if (held.current !== null && held.current.fingerprint !== fingerprint) hold(null);
  }, [fingerprint, hold]);

  const keyFor = useCallback(
    (state: unknown, currentStaffId: string): KeyedAttempt => {
      const stateFingerprint = JSON.stringify(state);
      const current = held.current;
      if (current !== null && current.fingerprint === stateFingerprint) {
        return { key: current.key, staffId: current.staffId, kept: true };
      }
      const fresh = {
        fingerprint: stateFingerprint,
        key: crypto.randomUUID(),
        staffId: currentStaffId,
      };
      hold(fresh);
      return { key: fresh.key, staffId: fresh.staffId, kept: false };
    },
    [hold],
  );

  const settle = useCallback(
    (status: number): void => {
      if (!keepsKey(status)) hold(null);
    },
    [hold],
  );

  return {
    keyFor,
    settle,
    keptStaffId: shown !== null && shown.fingerprint === fingerprint ? shown.staffId : null,
  };
}
