import { randomUUID } from 'node:crypto';
import { containsSecret } from '../redact.js';

/**
 * @typedef {{op:string,caller:string,text?:string,id?:string}} Request
 * @typedef {{id:string,from:string,text:string,state:string,answer?:string,timer:NodeJS.Timeout,deadline:number}} Message
 * @typedef {{name:string,agent:string,owner:string,limit:number,idleMs:number,timeoutMs:number}} SessionConfig
 * @typedef {{checkInput?:(text:string)=>void,turn:(text:string)=>Promise<string>,stop:()=>Promise<void>}} Transport
 */

/** @param {unknown} text @returns {string} */
export function messageText(text) {
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    Buffer.byteLength(text) > 65536
  )
    throw new Error('Expected a nonempty message of at most 64 KiB.');
  if (containsSecret(text)) throw new Error('Refused sensitive content.');
  return text;
}

/** One named, bounded conversation. Only this process owns the queue.
 * @param {SessionConfig & {transport?:Transport,expire:()=>void}} options */
export function createSession({
  name,
  agent,
  owner,
  limit,
  idleMs,
  timeoutMs,
  transport,
  expire,
}) {
  /** @type {Map<string,Message>} */
  const messages = new Map();
  /** @type {Message | undefined} */
  let active;
  let turns = 0;
  let closed = false;
  let idleUntil = Date.now() + idleMs;
  let expired = false;
  function expireIdle() {
    if (expired) return;
    expired = true;
    messages.clear();
    expire();
  }
  let idle = setTimeout(expireIdle, idleMs);
  /** @type {Promise<void> | undefined} */
  let stopped;
  const stop = () => (stopped ??= transport?.stop() ?? Promise.resolve());
  const pending = () =>
    [...messages.values()].filter(
      (m) => m.state === 'queued' || m.state === 'delivered'
    );
  function touch() {
    clearTimeout(idle);
    idleUntil = pending().length ? Infinity : Date.now() + idleMs;
    if (Number.isFinite(idleUntil)) idle = setTimeout(expireIdle, idleMs);
  }
  /** @param {Message} msg @param {string} state @param {string} [answer] */
  function finish(msg, state, answer) {
    clearTimeout(msg.timer);
    msg.state = state;
    msg.text = '';
    msg.answer = answer;
    touch();
  }
  function fail() {
    closed = true;
    for (const msg of pending())
      finish(msg, msg.state === 'queued' ? 'cancelled' : 'unknown');
    active = undefined;
    void stop();
  }
  /** @param {Message} msg */
  function timeout(msg) {
    if (transport && msg === active) fail();
    else finish(msg, 'expired');
  }
  // Timer callbacks may be delayed by synchronous work or machine sleep.
  function expireDue() {
    const now = Date.now();
    if (active && now >= active.deadline) return fail();
    for (const msg of pending())
      if (now >= msg.deadline) finish(msg, 'expired');
  }
  async function drain() {
    if (!transport || active || closed) return;
    expireDue();
    const next = pending()[0];
    if (!next) return;
    // A preceding reply can arrive while an exited provider drains stdout.
    // Keep undeliverable queued turns out of the delivered/unknown state.
    try {
      transport.checkInput?.(next.text);
    } catch {
      return fail();
    }
    active = next;
    turns++;
    next.state = 'delivered';
    try {
      const answer = await transport.turn(next.text);
      if (closed) return;
      if (Date.now() >= next.deadline) return fail();
      finish(next, 'replied', messageText(answer));
      active = undefined;
      if (turns >= limit) await stop();
      else void drain();
    } catch (error) {
      if (
        !closed &&
        error instanceof Error &&
        error.message === 'Agent authentication required.'
      )
        finish(next, 'authentication-required');
      fail();
    }
  }

  /** @param {Request} request */
  function handle({ op, text, id = '', caller }) {
    if (expired || Date.now() >= idleUntil) {
      expireIdle();
      throw new Error('Live session expired.');
    }
    expireDue();
    if (op === 'status')
      return {
        name,
        agent,
        mode: transport ? 'managed' : 'attached',
        status: closed
          ? 'closed'
          : active
            ? 'working'
            : pending().length
              ? 'pending'
              : messages.size >= limit
                ? 'exhausted'
                : 'idle',
        turns,
        limit,
        pending: pending().length,
      };
    if (op === 'send') {
      if (closed)
        throw new Error('Session closed. Stop it and start a new session.');
      if (messages.size >= limit) throw new Error('Turn limit reached.');
      if (pending().length >= 16) throw new Error('Inbox full.');
      const body = messageText(text);
      transport?.checkInput?.(body);
      const key = randomUUID();
      /** @type {Message} */
      const msg = {
        id: key,
        from: caller,
        text: body,
        state: 'queued',
        deadline: Date.now() + timeoutMs,
        timer: setTimeout(() => timeout(msg), timeoutMs),
      };
      messages.set(key, msg);
      touch();
      void drain();
      return { id: key, state: msg.state, timeoutMs };
    }
    const msg = messages.get(id);
    if (op === 'result') {
      if (!msg || msg.from !== caller)
        throw new Error('Unknown message for this caller.');
      return { id, state: msg.state, answer: msg.answer };
    }
    if (transport || caller !== owner)
      throw new Error('Only the attached owner can receive or reply.');
    if (op === 'inbox') {
      const inbox = pending().map((m) => {
        if (m.state === 'queued') turns++;
        m.state = 'delivered';
        return { id: m.id, from: m.from, text: m.text };
      });
      return { messages: inbox };
    }
    if (op === 'reply' && msg?.state === 'delivered') {
      finish(msg, 'replied', messageText(text));
      return { id, state: 'replied' };
    }
    throw new Error('Unknown or undelivered message.');
  }
  return {
    handle,
    fail,
    close() {
      fail();
      clearTimeout(idle);
      return stop();
    },
  };
}
