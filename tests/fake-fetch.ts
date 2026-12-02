import type { FetchLike } from "../src/telegram-client.ts";

export interface CapturedCall {
  url: string;
  init?: RequestInit;
  /** Raw bytes of the (possibly streaming) request body — drained by fake-fetch. */
  capturedBodyBytes?: Uint8Array;
}

export interface ScriptedResponse {
  status: number;
  body: unknown;
  /** Optional raw bytes — when set, `arrayBuffer()` returns these instead of a JSON body. */
  rawBytes?: Uint8Array;
}

type Handler = (url: string, init?: RequestInit) => ScriptedResponse | Promise<ScriptedResponse> | never;

/**
 * Drain a (possibly streaming) request body into bytes. If the stream errors
 * mid-way (e.g. a file truncated mid-upload), the error propagates — the same
 * contract as the real network path, surfacing FileAccessError to the caller.
 */
async function drainBody(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = Buffer.alloc(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * Scripted fetch stand-in. Responses come from `queue` (FIFO) first, then `handler`.
 * Every call is recorded in `calls` for assertions — with the request body drained
 * into `capturedBodyBytes` (when it is a ReadableStream).
 *
 * Ordering: the handler (or the queue) runs FIRST, so tests can mutate the
 * filesystem (e.g. truncate the file mid-stream) before the body drains —
 * which surfaces the mid-stream read error / short read exactly as the real path does.
 */
export function makeFakeFetch(handler?: Handler): {
  fetchImpl: FetchLike;
  calls: CapturedCall[];
  queue: ScriptedResponse[];
  setHandler(h: Handler): void;
} {
  const calls: CapturedCall[] = [];
  const queue: ScriptedResponse[] = [];
  let h = handler;
  const fetchImpl: FetchLike = async (url, init) => {
    let r = queue.shift();
    if (!r && h) r = await h(url, init);
    if (!r) throw new Error(`fake-fetch: no response scripted for ${url}`);
    const recorded: CapturedCall = { url, init };
    calls.push(recorded);
    if (init?.body instanceof ReadableStream) {
      recorded.capturedBodyBytes = await drainBody(init.body as ReadableStream<Uint8Array>);
    }
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      arrayBuffer: async () => r.rawBytes!.buffer.slice(r.rawBytes!.byteOffset, r.rawBytes!.byteOffset + r.rawBytes!.byteLength),
    } as unknown as Response;
  };
  return { fetchImpl, calls, queue, setHandler: (x) => (h = x) };
}
