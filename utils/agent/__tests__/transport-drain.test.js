import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { vi } from 'vitest';
import { openTransport } from '../transport.js';

vi.mock('node:child_process', { spy: true });

// Deliver stdout and exit events in a deterministic order independent of
// the OS pipe buffer size and scheduling of the child process.
function start(agent = 'agy') {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(/** @type {any} */ (child));
  const opening = openTransport({
    agent,
    bin: 'fixture',
    env: {},
    cwd: process.cwd(),
    onExit: vi.fn(),
  });
  child.emit('spawn');
  return { child, opening };
}

test('exit prevents startup even if the final ready frame arrives during drain', async () => {
  const { child, opening } = start('codex');
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('{"id":1,"result":{}}\n{"id":2,"result":{"config":{}}}\n');
  child.emit('exit', 2, null);
  child.stdout.write('{"id":3,"result":{"thread":{"id":"finished"}}}\n');
  setImmediate(() => child.emit('close'));
  await expect(opening).rejects.toThrow(/exited/);
});

test('exit rejects new input but lets the last buffered reply finish', async () => {
  const { child, opening } = start();
  const transport = await opening;
  const result = transport.turn('first');
  child.emit('exit', 0, null);
  child.stdout.write(
    '{"event":"result","result":{"status":"SUCCESS","response":"done"}}\n'
  );
  await expect(result).resolves.toBe('done');
  try {
    expect(() => transport.checkInput('later')).toThrow(/closed/);
  } finally {
    child.emit('close');
    await transport.stop();
  }
});

test('the 4 MiB limit applies to each line even when a single chunk includes the next reply', async () => {
  const { child, opening } = start();
  const transport = await opening;
  const answer = transport.turn('first');
  child.stdout.write(
    JSON.stringify('あ'.repeat(1398100)) +
      '\n{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n'
  );
  try {
    await expect(answer).resolves.toBe('ok');
  } finally {
    child.emit('close');
    await transport.stop();
  }
});
