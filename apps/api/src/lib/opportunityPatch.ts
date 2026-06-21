import { normalizeDateInput, normalizeUrl } from "./text.js";

export function patchNullableText(value: string | undefined, current: string | null): string | null {
  if (value === undefined) return current;
  return value.trim() || null;
}

export function patchNullableUrl(value: string | undefined, current: string | null): string | null {
  if (value === undefined) return current;
  return normalizeUrl(value);
}

export function patchNullableDate(value: string | undefined, current: string | null): string | null {
  if (value === undefined) return current;
  return normalizeDateInput(value);
}
