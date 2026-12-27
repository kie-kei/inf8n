import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ApiError, input } from "../shared/validation.ts";

export const receiptTTL = 7 * 86400_000;

export function sha256(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

export function validateKey(key: unknown): asserts key is string | undefined {
  if (key === undefined) return;
  input(typeof key === "string" && key.length <= 128 && key.trim() && key.isWellFormed() && !/\p{Cc}/u.test(key));
}

// Lookup and insertion share the caller's write transaction.
export function receipt(db: DatabaseSync, tokenId: number, operation: "commit" | "publish", key: unknown) {
  if (key === undefined) return;
  validateKey(key);
  const scope = [tokenId, operation, key];
  db.prepare(`DELETE FROM idempotency_keys WHERE token_id=? AND operation=? AND key=? AND created_at<=?`)
    .run(...scope, Date.now() - receiptTTL);
  const row = db.prepare("SELECT * FROM idempotency_keys WHERE token_id=? AND operation=? AND key=?").get(...scope);
  return {
    existing: !!row,
    replay(requestHash: string | null, messageHash?: string) {
      if (!row || (requestHash === null ? row.message_hash !== messageHash : row.request_hash !== requestHash))
        throw new ApiError(409, "IDEMPOTENCY_CONFLICT");
      return JSON.parse(String(row.response_json));
    },
    save(result: object, requestHash: string, messageHash: string | null = null) {
      db.prepare(`INSERT INTO idempotency_keys(token_id,operation,key,request_hash,message_hash,response_json,created_at)
        VALUES(?,?,?,?,?,?,?)`).run(...scope,requestHash,messageHash,JSON.stringify(result),Date.now());
    },
  };
}
