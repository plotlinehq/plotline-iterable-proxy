// Function URL plumbing: turns the Lambda event into a request, and streams the
// router's answer back without buffering it.

import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';

import { acceptsGzip, handle } from './proxy.mjs';

const KEEP_ALIVE_MS = 5000;

// AWS cuts a streamed response at 200 MB. Row data compresses well, so a caller
// that accepts gzip gets streamed bodies compressed. Short string bodies are left alone.
export function compressIfAccepted(requestHeaders, result, keepAliveMs = KEEP_ALIVE_MS) {
  if (!acceptsGzip(requestHeaders) || typeof result.body === 'string') return result;
  const source = Readable.from(result.body);
  const gzip = createGzip();
  // A failed row must still break the download, not end it cleanly.
  source.on('error', (error) => gzip.destroy(error));
  // A front door closes a quiet download (Cloudflare: after about two minutes). The blank line, which
  // row readers skip, and the flush keep it moving while Iterable is slow. Every chunk from the source
  // is a whole row, so a blank line never lands inside one.
  const timer = setInterval(() => {
    if (gzip.writableEnded || gzip.destroyed) return;
    gzip.write('\n');
    gzip.flush();
  }, keepAliveMs);
  gzip.on('close', () => clearInterval(timer));
  return { ...result, headers: { ...result.headers, 'content-encoding': 'gzip' }, body: source.pipe(gzip) };
}

function toRequest(event) {
  const headers = Object.fromEntries(
    Object.entries(event.headers || {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const rawBody = event.body || '';
  return {
    method: event.requestContext?.http?.method || 'GET',
    path: event.rawPath || '/',
    query: event.rawQueryString || '',
    headers,
    body: event.isBase64Encoded ? Buffer.from(rawBody, 'base64').toString('utf8') : rawBody,
  };
}

async function write(stream, chunk) {
  if (!stream.write(chunk)) await new Promise((resolve) => stream.once('drain', resolve));
}

// Wraps the router as a streaming Lambda handler. loadDeps supplies the keys and config.
export const createHandler = (loadDeps) =>
  awslambda.streamifyResponse(async (event, responseStream) => {
    const request = toRequest(event);
    let result;
    try {
      result = compressIfAccepted(request.headers, await handle(request, await loadDeps()));
    } catch (error) {
      console.error(JSON.stringify({ error: 'proxy_failure', message: error.message }));
      result = {
        status: 502,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msg: 'PII proxy failed to complete the request', code: 'PiiProxyError' }),
      };
    }

    const stream = awslambda.HttpResponseStream.from(responseStream, {
      statusCode: result.status,
      headers: result.headers,
    });
    try {
      if (typeof result.body === 'string') {
        // An empty first write keeps the Function URL from mis-framing an empty body.
        await write(stream, result.body === '' ? '\n' : result.body);
      } else {
        let wrote = false;
        for await (const chunk of result.body) {
          await write(stream, chunk);
          wrote = true;
        }
        if (!wrote) await write(stream, '\n');
      }
    } catch (error) {
      // The status line is already sent, so the only honest signal left is to
      // cut the stream: the caller sees a broken download and must not advance.
      console.error(JSON.stringify({ error: 'stream_failure', message: error.message }));
      stream.destroy(error);
      return;
    }
    stream.end();
  });
