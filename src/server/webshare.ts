import { connect } from 'cloudflare:sockets';
import { makeTLSClient, setCryptoImplementation } from '@reclaimprotocol/tls';
import { webcryptoCrypto } from '@reclaimprotocol/tls/webcrypto';

setCryptoImplementation(webcryptoCrypto);

const youtubeOrigin = 'https://www.youtube.com';
const maxHeaderBytes = 32 * 1024;
const maxBodyBytes = 6 * 1024 * 1024;
const encoder = new TextEncoder();
const headerDecoder = new TextDecoder('latin1');
const quiet = () => {};
const tlsLogger = { trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet };
class HttpResponseError extends Error {}

async function write(socket: Socket, message: string) {
  const writer = socket.writable.getWriter();
  try {
    await writer.write(encoder.encode(message));
  } finally {
    writer.releaseLock();
  }
}

function join(chunks: Uint8Array[], size: number) {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function readHeaders(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let pending = new Uint8Array();
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new HttpResponseError('Incomplete HTTP headers');
    pending = join([pending, value], pending.length + value.length);
    const prefix = headerDecoder.decode(pending.subarray(0, maxHeaderBytes));
    const end = prefix.indexOf('\r\n\r\n');
    if (end === -1) {
      if (pending.length >= maxHeaderBytes) throw new HttpResponseError('HTTP headers exceeded the limit');
      continue;
    }
    const [statusLine, ...headerLines] = prefix.slice(0, end).split('\r\n');
    const status = Number(/^HTTP\/1\.[01] ([1-5][0-9]{2})(?: |$)/.exec(statusLine)?.[1]);
    if (!status) throw new HttpResponseError('Invalid HTTP status line');
    const headers = new Headers();
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    return { status, headers, remainder: pending.subarray(end + 4) };
  }
}

async function readYoutubeResponse(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  try {
    const { status, headers, remainder } = await readHeaders(reader);
    if (status !== 200) return new Response(null, { status, headers });
    const length = headers.get('Content-Length');
    const expected = length === null ? undefined : Number(length);
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0 || expected > maxBodyBytes)) {
      throw new HttpResponseError('Invalid or excessive YouTube response length');
    }
    // The GET uses HTTP/1.0 and requests an uncompressed body.
    if (headers.has('Transfer-Encoding') || ![null, 'identity'].includes(headers.get('Content-Encoding'))) {
      throw new HttpResponseError('Unexpected YouTube response encoding');
    }
    const chunks: Uint8Array[] = [remainder];
    let size = remainder.length;
    while (expected === undefined || size < expected) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBodyBytes) throw new HttpResponseError('YouTube response exceeded the limit');
      chunks.push(value);
    }
    if (size > maxBodyBytes || (expected !== undefined && size !== expected)) {
      throw new HttpResponseError('Invalid YouTube response body length');
    }
    return new Response(join(chunks, size), { status, headers });
  } finally {
    reader.releaseLock();
  }
}

async function requestInsideTunnel(socket: Socket, target: URL) {
  // Workerd's native startTls does not reliably honor the tunneled peer hostname.
  // Send SNI and verify the YouTube certificate inside the existing CONNECT tunnel.
  const reader = socket.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const writer = socket.writable.getWriter();
  let onHandshake!: () => void;
  let rejectHandshake!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    onHandshake = resolve;
    rejectHandshake = reject;
  });
  void ready.catch(() => {});
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const plaintext = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  let ended = false;
  let received = 0;
  function finish(error?: unknown) {
    if (ended) return;
    ended = true;
    rejectHandshake(new HttpResponseError('YouTube TLS handshake did not complete'));
    if (error) controller.error(error);
    else controller.close();
  }
  const tls = makeTLSClient({
    host: target.hostname,
    logger: tlsLogger,
    verifyServerCertificate: true,
    async fetchCertificateBytes() {
      throw new HttpResponseError('YouTube did not provide a complete certificate chain');
    },
    namedCurves: ['SECP256R1'],
    cipherSuites: ['TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384'],
    applicationLayerProtocols: ['http/1.1'],
    async write({ header, content }) {
      await writer.write(header);
      await writer.write(content);
    },
    onHandshake,
    onApplicationData(chunk) {
      if (ended) return;
      received += chunk.length;
      if (received > maxHeaderBytes + maxBodyBytes) throw new HttpResponseError('YouTube response exceeded the limit');
      controller.enqueue(chunk);
    },
    onTlsEnd: error => finish(error),
  });
  const pump = (async () => {
    try {
      while (!ended) {
        const { value, done } = await reader.read();
        if (done) break;
        await tls.handleReceivedBytes(value);
      }
      finish();
    } catch (error) {
      finish(error);
    }
  })();
  try {
    await tls.startHandshake();
    await ready;
    await tls.write(encoder.encode(`GET ${target.pathname}${target.search} HTTP/1.0\r\nHost: ${target.hostname}\r\nAccept-Language: en-US,en;q=0.8\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`));
    return await readYoutubeResponse(plaintext);
  } finally {
    finish();
    await reader.cancel().catch(() => {});
    await pump;
    reader.releaseLock();
    writer.releaseLock();
  }
}

export async function fetchYoutubeViaWebshare(target: URL, proxyUrl: string, signal: AbortSignal): Promise<Response> {
  let stage = 'configuration';
  let socket: Socket | undefined;
  const close = () => { void socket?.close().catch(() => {}); };
  try {
    if (target.origin !== youtubeOrigin || target.username || target.password
        || !['/watch', '/api/timedtext'].includes(target.pathname)) {
      throw new HttpResponseError('Unsupported proxy destination');
    }
    const proxy = new URL(proxyUrl.trim());
    if (proxy.protocol !== 'http:' || proxy.hostname !== 'p.webshare.io' || !proxy.username || !proxy.password
        || proxy.pathname !== '/' || proxy.search || proxy.hash) {
      throw new HttpResponseError('Invalid Webshare proxy configuration');
    }
    signal.throwIfAborted();
    const authority = `${target.hostname}:443`;
    const auth = btoa(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`);
    stage = 'TCP connection';
    socket = connect({ hostname: proxy.hostname, port: Number(proxy.port || 80) },
      { secureTransport: 'off', allowHalfOpen: false });
    signal.addEventListener('abort', close, { once: true });
    void socket.closed.catch(() => {});
    await socket.opened;
    stage = 'HTTP CONNECT';
    await write(socket, `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    const reader = socket.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    try {
      const { status, remainder } = await readHeaders(reader);
      if (status !== 200 || remainder.length) throw new HttpResponseError(`Unexpected CONNECT response (${status})`);
    } finally {
      reader.releaseLock();
    }
    signal.throwIfAborted();
    stage = 'YouTube HTTPS request';
    return await requestInsideTunnel(socket, target);
  } catch (error) {
    console.warn('Webshare transport failed', stage, error instanceof HttpResponseError ? error.message : 'Socket closed or unavailable');
    throw error;
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
