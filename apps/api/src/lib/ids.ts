import { randomUUID } from "node:crypto";

/** Generate a prefixed, collision-resistant id (e.g. `opp_<uuid>`). */
export function generateId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}
