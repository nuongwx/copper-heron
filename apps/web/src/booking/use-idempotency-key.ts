import { useEffect, useMemo, useRef } from "react";

interface HeldKey {
  fingerprint: string;
  key: string;
}

export interface IdempotencyKey {
  keyFor: (formState: unknown) => string;
  settle: (status: number) => void;
}

const NO_ANSWER = 0;
const FIRST_SERVER_ERROR = 500;

export function keepsKey(status: number): boolean {
  return status === NO_ANSWER || status >= FIRST_SERVER_ERROR;
}

export function useIdempotencyKey(formState: unknown): IdempotencyKey {
  const fingerprint = JSON.stringify(formState);
  const held = useRef<HeldKey | null>(null);

  useEffect(() => {
    if (held.current !== null && held.current.fingerprint !== fingerprint) held.current = null;
  }, [fingerprint]);

  return useMemo(
    () => ({
      keyFor: (state: unknown): string => {
        const stateFingerprint = JSON.stringify(state);
        if (held.current === null || held.current.fingerprint !== stateFingerprint) {
          held.current = { fingerprint: stateFingerprint, key: crypto.randomUUID() };
        }
        return held.current.key;
      },
      settle: (status: number): void => {
        if (!keepsKey(status)) held.current = null;
      },
    }),
    [],
  );
}
