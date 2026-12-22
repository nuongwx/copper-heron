export function fieldOf(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Reflect.get(value, name);
}

export function sqlStateOf(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const code = fieldOf(err, "code");
  return typeof code === "string" ? code : undefined;
}
