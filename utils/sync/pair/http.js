import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** @typedef {(route:string,body:any)=>Promise<any>} Call
 * @typedef {{origin:string,port:number,html:string,scanner?:string,call:Call}} Listener */
const phone = new Set(['page', 'register', 'finish', 'review', 'decide']);
const device = new Set(['info', 'request', 'prove', 'status']);

/** @param {Listener} options */
export function listenPairing({ origin, port, html, scanner, call }) {
  const { host } = new URL(origin);
  const artwork = readFileSync(new URL('./window.webp', import.meta.url));
  const server = createServer(
    { maxHeaderSize: 8192, requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Permissions-Policy',
        'camera=(self), microphone=(), geolocation=()'
      );
      const refuse = () => {
        res.writeHead(403);
        res.end();
      };
      if (req.headers.host !== host) return refuse();
      if (req.method === 'GET' && req.url === '/') {
        const nonce = randomBytes(20).toString('base64');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; img-src 'self'; script-src 'nonce-" +
            nonce +
            "'; style-src 'nonce-" +
            nonce +
            "'"
        );
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html.replaceAll('NONCE_VALUE', nonce));
        return;
      }
      if (req.method === 'GET' && req.url === '/window.webp') {
        res.setHeader('Content-Type', 'image/webp');
        res.end(artwork);
        return;
      }
      if (req.method === 'GET' && req.url === '/scanner.js' && scanner) {
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        res.end(scanner);
        return;
      }
      const route = req.url?.slice(5) ?? '';
      const from = req.headers['x-kyoten-pair'];
      const allowed =
        (from === 'phone' &&
          phone.has(route) &&
          req.headers.origin === origin) ||
        (from === 'device' &&
          device.has(route) &&
          req.headers.origin === undefined);
      if (
        !allowed ||
        req.url !== '/api/' + route ||
        req.method !== 'POST' ||
        req.headers['content-type'] !== 'application/json'
      )
        return refuse();
      res.setHeader('Content-Type', 'application/json');
      try {
        let bytes = 0;
        const chunks = [];
        for await (const part of req) {
          bytes += part.length;
          if (bytes > 65536) throw new Error('Oversize body');
          chunks.push(part);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new Error('Invalid body');
        // The owner can take the rest of the five-minute setup window to
        // confirm. Only this response needs longer than the usual idle limit.
        if (route === 'finish') req.socket.setTimeout(315000);
        res.end(JSON.stringify(await call(route, body)));
      } catch {
        res.statusCode = 400;
        res.end('{"error":"Request refused or expired."}');
      }
    }
  );
  server.maxConnections = 24;
  server.setTimeout(130000, (socket) => socket.destroy());
  return server.listen(port, '127.0.0.1');
}
