export class ApiError extends Error {
  status: number;
  details?: Record<string, unknown>;
  constructor(status: number, code: string, details?: Record<string, unknown>) {
    super(code);
    this.status = status;
    this.details = details;
  }
}

export function filePath(path: string | null) {
  if (!path || !path.isWellFormed() || path !== path.normalize("NFC") || /[\\\p{Cc}]/u.test(path) ||
      /^[a-z]:\//i.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new ApiError(400, "INVALID_PATH");
  }
  return path;
}

export function input(valid: unknown): asserts valid {
  if (!valid) throw new ApiError(400, "INVALID_PARAMETER");
}

export function object(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  input(value !== null && typeof value === "object" && !Array.isArray(value));
  input(Object.keys(value).every(key => keys.includes(key)));
}
