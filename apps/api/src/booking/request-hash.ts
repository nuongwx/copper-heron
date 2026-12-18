import { createHmac } from "node:crypto";
import canonicalize from "canonicalize";

export function requestHash(body: unknown, secret: string): string {
  const canonical = canonicalize(body);
  if (canonical === undefined) throw new TypeError("Request body has no JSON form");
  return createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
}
