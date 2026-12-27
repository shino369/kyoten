import { vi } from 'vitest';
import { once } from 'node:events';
import { request } from 'node:http';
import { listenPairing } from '../pair/http.js';
import { startListener } from '../pair/listener.js';

const origin = 'https://main.example.ts.net:9443';
/** @param {number} port @param {string} path @param {{headers?:Record<string,string|undefined>,body?:string,method?:string}} [options] */
function send(port, path, { headers = {}, body = '{}', method = 'POST' } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          host: new URL(origin).host,
          'x-kyoten-pair': 'phone',
          origin,
          'content-type': 'application/json',
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (part) => {
          data += part;
        });
        res.on('end', () =>
          resolve({ code: res.statusCode, data, headers: res.headers })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}
test('loopback HTTP strictly gates the mobile API, limits payloads and never relays internal errors', async () => {
  let finishTimeout;
  /** @type {import('node:net').Socket} */
  let socket;
  const called = vi.fn(async (route) => {
    if (route === 'finish') {
      finishTimeout = socket.timeout;
      throw new Error('sensitive diagnostics');
    }
    return { route };
  });
  const server = listenPairing({
    origin,
    port: 0,
    html: '<p>page</p>',
    call: called,
  });
  await once(server, 'listening');
  const { port, address } = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  try {
    expect(address).toBe('127.0.0.1');
    expect(await send(port, '/', { method: 'GET', body: '' })).toMatchObject({
      code: 200,
      headers: {
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'cross-origin-resource-policy': 'same-origin',
        'content-security-policy': expect.stringContaining("img-src 'self';"),
      },
    });
    const get = { method: 'GET', body: '' };
    expect(await send(port, '/window.webp', get)).toMatchObject({
      code: 200,
      headers: {
        'content-type': 'image/webp',
        'cross-origin-resource-policy': 'same-origin',
        'cache-control': 'no-store',
      },
    });
    expect(
      await send(port, '/window.webp', {
        ...get,
        headers: { host: 'elsewhere.test' },
      })
    ).toMatchObject({ code: 403 });
    expect(await send(port, '/window.webp')).toMatchObject({ code: 403 });
    expect(await send(port, '/worker.js', get)).toMatchObject({ code: 403 });
    for (const headers of [
      { origin: 'https://elsewhere.example.ts.net' },
      { origin: '' },
      { host: 'elsewhere.test' },
      { 'content-type': 'text/plain' },
      { 'x-kyoten-pair': 'device' },
    ])
      expect(await send(port, '/api/review', { headers })).toMatchObject({
        code: 403,
      });
    for (const body of ['[1]', 'null', '{', '"test"', '1'.repeat(70000)])
      expect(await send(port, '/api/review', { body })).toMatchObject({
        code: 400,
      });
    expect(await send(port, '/api/other')).toMatchObject({ code: 403 });
    expect(
      await send(port, '/api/review', { method: 'OPTIONS' })
    ).toMatchObject({ code: 403 });
    expect(called).not.toHaveBeenCalled();
    expect(await send(port, '/api/review')).toMatchObject({
      code: 200,
      data: '{"route":"review"}',
    });
    server.once('request', (req) => {
      socket = req.socket;
    });
    const failed = await send(port, '/api/finish');
    expect(finishTimeout).toBeGreaterThan(300000);
    expect(failed.code).toBe(400);
    expect(failed.data).not.toContain('sensitive');
  } finally {
    server.close();
  }
});
test('a separate restricted listener forwards only API data to the owner', async () => {
  const server = await startListener({
    origin,
    port: 0,
    html: 'hello',
    call: async (route) => {
      if (route === 'review') throw new Error('private failure');
      return { ok: true };
    },
  });
  try {
    expect(await send(server.port, '/api/page')).toMatchObject({
      code: 200,
      data: '{"ok":true}',
    });
    expect(await send(server.port, '/api/review')).toMatchObject({ code: 400 });
    await expect(
      startListener({
        origin,
        port: server.port,
        html: 'busy',
        call: async () => ({}),
      })
    ).rejects.toThrow();
  } finally {
    await server.close();
  }
}, 15000);
