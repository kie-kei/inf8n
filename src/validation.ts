export class ApiError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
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
