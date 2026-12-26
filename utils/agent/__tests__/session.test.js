import { vi } from 'vitest';
import { createSession } from '../session.js';

const owner = 'codex-1234';
const other = 'dsh-5678';
/** @param {any} turn */
function setup(turn, limit = 3) {
  const stop = vi.fn(async () => {});
  const expire = vi.fn();
  const session = createSession({
    name: 'helper',
    agent: 'agy',
    owner,
    limit,
    idleMs: 1200,
    timeoutMs: 1000,
    transport: turn ? { turn, stop } : undefined,
    expire,
  });
  const cmd = (/** @type {string} */ op, text = '', id = '', caller = owner) =>
    session.handle({ op, text, id, caller });
  return { cmd, expire, stop, session };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('idle expiry invalidates completed replies even before the timer callback', () => {
  const { cmd, expire } = setup(null);
  const { id } = cmd('send', 'text');
  cmd('inbox');
  cmd('reply', 'ok', id);
  vi.setSystemTime(Date.now() + 1300);
  expect(() => cmd('result', '', id)).toThrow(/expired/);
  expect(() => cmd('send', 'new')).toThrow(/expired/);
  expect(expire).toHaveBeenCalledTimes(1);
});

test('a blocked event loop cannot accept a late reply or dispatch another expired turn', async () => {
  const turn = vi.fn(async () => 'too late');
  const { cmd } = setup(turn);
  const first = cmd('send', 'one');
  const second = cmd('send', 'two');
  vi.setSystemTime(Date.now() + 1100);
  await Promise.resolve();
  expect(cmd('result', '', first.id).state).toBe('unknown');
  expect(cmd('result', '', second.id).state).toBe('cancelled');
  expect(turn).toHaveBeenCalledTimes(1);
});

test('expired items cannot be polled or delivered during a timer delay', () => {
  const attached = setup(null);
  const working = setup(() => new Promise(() => {}));
  const queued = attached.cmd('send', 'question');
  const sent = working.cmd('send', 'question');
  vi.setSystemTime(Date.now() + 1100);
  expect(attached.cmd('inbox').messages).toEqual([]);
  expect(attached.cmd('result', '', queued.id).state).toBe('expired');
  expect(working.cmd('result', '', sent.id).state).toBe('unknown');
});

test('only recognized authentication errors reach the caller', async () => {
  const { cmd } = setup(async () => {
    throw new Error('Agent authentication required.');
  });
  const msg = cmd('send', 'request');
  await vi.advanceTimersByTimeAsync(10);
  expect(cmd('result', '', msg.id).state).toBe('authentication-required');
});

test('orders turns, binds answers to the sender, stops at the cap and expires', async () => {
  const turn = vi.fn(async (text) => text + '!');
  const { cmd, stop, expire } = setup(turn, 2);
  const first = cmd('send', 'first');
  const next = cmd('send', 'second');
  expect(cmd('status')).toMatchObject({ status: 'working', turns: 1 });
  expect(cmd('result', '', next.id).state).toBe('queued');
  expect(() => cmd('send', 'third')).toThrow(/limit/);
  expect(() => cmd('result', '', first.id, other)).toThrow(/message/);
  await vi.advanceTimersByTimeAsync(1);
  expect(cmd('result', '', first.id).answer).toBe('first!');
  expect(cmd('result', '', next.id).answer).toBe('second!');
  expect(turn.mock.calls).toEqual([['first'], ['second']]);
  expect(stop).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1200);
  expect(expire).toHaveBeenCalled();
});
test('queued work is cancelled without a turn if the provider exits while draining', async () => {
  let exited = false;
  const transport = {
    checkInput() {
      if (exited) throw new Error('closed');
    },
    turn: vi.fn(async () => 'last reply'),
    stop: async () => {},
  };
  const session = createSession({
    name: 'test',
    agent: 'agy',
    owner,
    limit: 3,
    idleMs: 1200,
    timeoutMs: 1000,
    transport,
    expire: vi.fn(),
  });
  const first = session.handle({ op: 'send', caller: owner, text: 'first' });
  const second = session.handle({ op: 'send', caller: owner, text: 'next' });
  exited = true;
  await vi.advanceTimersByTimeAsync(1);
  expect(
    session.handle({ op: 'result', caller: owner, id: first.id }).answer
  ).toBe('last reply');
  expect(
    session.handle({ op: 'result', caller: owner, id: second.id }).state
  ).toBe('cancelled');
  expect(session.handle({ op: 'status', caller: owner }).turns).toBe(1);
  await session.close();
});

test('an attached session only permits its owner to receive or reply', async () => {
  const { cmd } = setup(null);
  const { id } = cmd('send', 'question', '', other);
  expect(() => cmd('inbox', '', '', other)).toThrow(/owner/);
  expect(() => cmd('reply', 'answer', id, other)).toThrow(/owner/);
  expect(cmd('inbox').messages).toEqual([
    { id, from: other, text: 'question' },
  ]);
  expect(cmd('result', '', id, other).state).toBe('delivered');
  cmd('reply', 'answer', id);
  expect(() => cmd('reply', 'again', id)).toThrow(/message/);
  expect(cmd('result', '', id, other).answer).toBe('answer');
  cmd('send', 'unanswered');
  await vi.advanceTimersByTimeAsync(1001);
  expect(cmd('inbox').messages).toEqual([]);
});
test('a timeout leaves the delivered outcome unknown and never sends queued work', async () => {
  const turn = vi.fn(() => new Promise(() => {}));
  const { cmd, stop } = setup(turn);
  const first = cmd('send', 'first');
  const next = cmd('send', 'second');
  await vi.advanceTimersByTimeAsync(1100);
  expect(cmd('result', '', first.id).state).toBe('unknown');
  expect(cmd('result', '', next.id).state).toBe('cancelled');
  expect(stop).toHaveBeenCalledTimes(1);
  expect(turn).toHaveBeenCalledTimes(1);
});
test('rejects sensitive and oversized input and surfaces process failure', async () => {
  const { cmd, session } = setup(async () => {
    throw new Error('private diagnostic');
  });
  expect(() => cmd('send', ' ')).toThrow();
  expect(() => cmd('send', 'x'.repeat(70000))).toThrow();
  expect(() => cmd('send', 'ghp_' + 'bA12'.repeat(10))).toThrow();
  expect(() => cmd('inbox')).toThrow();
  expect(() => cmd('other')).toThrow();
  const msg = cmd('send', 'hi');
  await vi.advanceTimersByTimeAsync(1);
  expect(cmd('result', '', msg.id)).toMatchObject({ state: 'unknown' });
  expect(() => cmd('send', 'another')).toThrow(/closed/);
  await session.close();
});

test('attached queues stay bounded even if the owner never acknowledges', () => {
  const { cmd } = setup(null, 20);
  for (let i = 0; i < 16; i++) cmd('send', 'request');
  expect(() => cmd('send', 'last')).toThrow(/full/);
  expect(cmd('status').status).toBe('pending');
  expect(cmd('inbox').messages).toHaveLength(16);
  expect(cmd('inbox').messages).toHaveLength(16);
  expect(cmd('status').turns).toBe(16);
});
test('a delayed answer after close cannot revive pending work', async () => {
  const { cmd, session } = setup(async () => 'reply');
  const m = cmd('send', 'test');
  await session.close();
  expect(cmd('status').status).toBe('closed');
  expect(cmd('result', '', m.id).state).toBe('unknown');
});
test('idle and exhausted states report accurate counts', async () => {
  const { cmd } = setup(async () => 'reply', 2);
  expect(cmd('status').status).toBe('idle');
  cmd('send', 'one');
  await vi.advanceTimersByTimeAsync(1);
  expect(cmd('status').turns).toBe(1);
  cmd('send', 'two');
  await vi.advanceTimersByTimeAsync(1);
  expect(cmd('status').status).toBe('exhausted');
});
