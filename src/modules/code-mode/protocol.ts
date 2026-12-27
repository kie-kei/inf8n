export const timeoutMs = 10_000;

// One byte for the kind and four for the UTF-8 payload length.
export const headerSize = 5;
export const kind = { source: 1, result: 2, error: 3, request: 4, reply: 5, diagnostic: 6, methods: 7, helpers: 8, loadHelper: 9 } as const;

export function frame(type: number, text: string) {
  const size = Buffer.byteLength(text);
  const bytes = Buffer.allocUnsafe(headerSize + size);
  bytes[0] = type;
  bytes.writeUInt32BE(size, 1);
  bytes.write(text, headerSize);
  return bytes;
}
