import { request } from 'node:http';
import { Readable } from 'node:stream';

/**
 * OpenCode's blocking prompt endpoint sends its answer after the agent
 * finishes. SSE traffic on the other connection cannot reset Node fetch's
 * five-minute headers/body timers. Use a single local HTTP connection with
 * the turn's AbortSignal instead of changing the app-wide dispatcher.
 */
export async function openCodePromptFetch(input: Request): Promise<Response> {
  const url = new URL(input.url);
  if (input.method !== 'POST' || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
      !/^\/session\/[^/]+\/message$/.test(url.pathname)) {
    throw new Error('Expected the local OpenCode session prompt endpoint');
  }
  const body = Buffer.from(await input.arrayBuffer());
  input.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST',
      agent: false,
      signal: input.signal,
      headers: { ...Object.fromEntries(input.headers), 'content-length': body.length },
    }, res => {
      const status = res.statusCode ?? 500;
      const headers = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
    });
    req.once('error', reject);
    req.end(body);
  });
}
