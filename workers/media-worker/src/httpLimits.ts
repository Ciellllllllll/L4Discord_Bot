// 応答本文を上限付きで読み切る。上限を超えたら読み込みを止めて例外にする。
export async function readResponseArrayBufferWithLimit(res: Response, maxResponseBytes: number): Promise<ArrayBuffer> {
  if (!res.body) {
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > maxResponseBytes) {
      throw new Error(`HTTP response too large (${buffer.byteLength} > ${maxResponseBytes})`);
    }
    return buffer;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxResponseBytes) {
        throw new Error(`HTTP response too large (${total} > ${maxResponseBytes})`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}
