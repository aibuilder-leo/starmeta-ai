const MAX_RESPONSE_BYTES = 512 * 1024;

/** Bound decoded bytes too, including chunked and compressed provider responses. */
export async function readBoundedJson(response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<unknown> {
  const type = response.headers.get('content-type') ?? '';
  const reader = response.body?.getReader();
  if (!reader) throw new Error('missing_body');
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    if (!/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(type)) throw new Error('invalid_content_type');
    if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('response_too_large');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('response_too_large');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}
