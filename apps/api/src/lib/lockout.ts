import { tooManyRequests } from "./httpError.js";

/**
 * In-memory login lockout: after too many failed attempts for a key
 * (profile + client IP) within a rolling window, further attempts are rejected
 * for a cool-down period. This complements the per-IP rate limiter by also
 * slowing a focused brute force against one profile.
 *
 * NOTE: state is in-process, so it enforces correctly only while the API runs
 * as a single replica (the current deployment), like the AI fair-share slots.
 * For multi-replica, back this with Redis or a Postgres table.
 */
type Attempt = { fails: number; firstAt: number; lockUntil: number };

const attempts = new Map<string, Attempt>();

const MAX_FAILS = 8;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 10_000;

function sweepIfLarge(now: number): void {
  if (attempts.size < MAX_ENTRIES) return;
  for (const [key, entry] of attempts) {
    if (entry.lockUntil < now && now - entry.firstAt > WINDOW_MS) {
      attempts.delete(key);
    }
  }
}

/** Throw 429 if the key is currently locked out. Call before checking creds. */
export function assertNotLockedOut(key: string): void {
  const entry = attempts.get(key);
  if (entry && entry.lockUntil > Date.now()) {
    throw tooManyRequests("Too many failed attempts. Please wait and try again.");
  }
}

/** Record a failed attempt; locks the key once MAX_FAILS is reached. */
export function recordFailure(key: string): void {
  const now = Date.now();
  sweepIfLarge(now);
  const entry = attempts.get(key);
  if (!entry || now - entry.firstAt > WINDOW_MS) {
    attempts.set(key, { fails: 1, firstAt: now, lockUntil: 0 });
    return;
  }
  entry.fails += 1;
  if (entry.fails >= MAX_FAILS) {
    entry.lockUntil = now + LOCK_MS;
  }
}

/** Clear all failure state for a key after a successful login. */
export function recordSuccess(key: string): void {
  attempts.delete(key);
}
