export function redactSensitiveText(raw: unknown): string
export function sanitizeText(raw: unknown, maxLen?: number): string
export function sanitizeSingleLine(
  raw: unknown,
  maxLen?: number,
  options?: { backticks?: boolean }
): string
