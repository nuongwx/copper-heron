export interface SeededStaff {
  id: string;
  name: string;
}

export const SEEDED_STAFF = [
  { id: "80000000-0000-4000-8000-000000000001", name: "Riley" },
  { id: "80000000-0000-4000-8000-000000000002", name: "Sam" },
  { id: "80000000-0000-4000-8000-000000000003", name: "Linh" },
] as const satisfies readonly SeededStaff[];
