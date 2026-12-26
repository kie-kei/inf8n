import type { IncomingMessage } from "node:http";
import { ApiError } from "../shared/validation.ts";

export async function readJson(req: IncomingMessage, max = 64 * 1024, allowEmpty = false): Promise<unknown> {
  try {
    const text = await readUtf8(req, max, new ApiError(413, "BODY_TOO_LARGE"));
    return allowEmpty && !text ? {} : JSON.parse(text);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "INVALID_JSON");
  }
}

export async function readUtf8(stream: AsyncIterable<Buffer>, max: number, tooLarge: Error) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) throw tooLarge;
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
}
