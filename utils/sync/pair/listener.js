import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

/** @param {import('./http.js').Listener} options */
export async function startListener({ call, ...init }) {
  const child = fork(new URL('./worker.js', import.meta.url), [], {
    env: { SystemRoot: process.env.SystemRoot },
    execArgv: [
      '--permission',
      '--allow-fs-read=' + fileURLToPath(new URL('./', import.meta.url)),
    ],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  });
  const ended = once(child, 'exit');
  const ready = once(child, 'message');
  child.send(init);
  const result = await Promise.race([ready, ended]);
  const port = result[0]?.port;
  if (!port)
    throw new Error('Pairing listener unavailable. Check the local port.');
  child.on('message', async (/** @type {any} */ frame) => {
    const { request, route, body } = frame;
    try {
      const value = await call(route, body);
      if (child.connected) child.send({ request, ok: true, value });
    } catch {
      if (child.connected) child.send({ request, ok: false });
    }
  });
  return {
    port,
    ended,
    async close() {
      if (child.connected) child.disconnect();
      await ended;
    },
  };
}
