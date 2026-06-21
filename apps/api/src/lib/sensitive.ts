const SENSITIVE_PATTERN =
  /\b(password|passcode|api[\s_-]?key|secret|access[\s_-]?token|bearer\s+[a-z0-9._-]{8,}|ssn|social security|credit card|private key)\b|-----BEGIN/i;

export function isSensitiveText(value: string): boolean {
  return SENSITIVE_PATTERN.test(value);
}
