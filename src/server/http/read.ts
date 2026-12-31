/** Reads a body of up to `max` bytes. Null means that there was more, and the rest wasn't read. */
export async function readCapped(stream: ReadableStream<Uint8Array> | null, max: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (stream) {
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > max) return null;
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}
