// Restricted HTTP child. No vault file access or inherited provider environment.
import { listenPairing } from './http.js';
/** @type {Map<number,{resolve:(value:any)=>void,reject:()=>void}>} */
const pending = new Map();
let id = 0;
process.once('message', (/** @type {any} */ init) => {
  const server = listenPairing({
    ...init,
    call: (/** @type {string} */ route, /** @type {object} */ body) =>
      new Promise((resolve, reject) => {
        const request = ++id;
        pending.set(request, { resolve, reject });
        process.send?.({ request, route, body });
      }),
  });
  server.once('listening', () =>
    process.send?.({
      port: /** @type {import('node:net').AddressInfo} */ (server.address())
        .port,
    })
  );
  server.once('error', () => process.exit(1));
  process.on('message', (/** @type {any} */ reply) => {
    const job = pending.get(reply.request);
    pending.delete(reply.request);
    if (reply.ok) job?.resolve(reply.value);
    else job?.reject();
  });
});
process.once('disconnect', () => process.exit(0));
