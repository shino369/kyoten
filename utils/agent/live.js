import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ALL_AGENTS } from '../loop/adapters.js';
import { envSecrets, scrubSecrets } from '../loop/dscc.js';
import {
  currentTask,
  resolveTaskName,
  sessionFromEnv,
  sessionHarness,
} from '../task/store.js';
import { messageText } from './session.js';
import { checkedName, digest, directory, list, request } from './ipc.js';
import { launch } from './host.js';

const FLAGS = /** @type {const} */ ({
  name: { type: 'string' },
  bin: { type: 'string' },
  'idle-min': { type: 'string' },
  'max-turns': { type: 'string' },
  'timeout-min': { type: 'string' },
  wait: { type: 'boolean' },
  all: { type: 'boolean' },
  task: { type: 'string' },
  json: { type: 'boolean' },
});
const COMMANDS = /** @type {Record<string,string[]>} */ ({
  start: ['name', 'bin', 'idle-min', 'max-turns', 'timeout-min'],
  attach: ['idle-min', 'max-turns', 'timeout-min'],
  sessions: [],
  send: ['wait'],
  wait: [],
  inbox: ['wait', 'timeout-min'],
  reply: [],
  stop: ['all'],
});

/** @param {string} command */
export const isLive = (command) => Object.hasOwn(COMMANDS, command);

/** @param {string|undefined} raw @param {number} fallback @param {number} max */
function bound(raw, fallback, max) {
  const value = Number(raw ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error('Expected an integer between 1 and ' + max + '.');
  return value;
}

/** @param {string[]} argv @param {Pick<import('./cli.js').AgentDeps,'rootDir'|'env'|'readStdin'|'log'>} d */
export async function live(argv, d) {
  const [command, ...args] = argv;
  const { positionals, values } = parseArgs({
    args,
    options: FLAGS,
    allowPositionals: true,
  });
  const usage = () => {
    throw new Error(
      'Invalid arguments for agent ' + command + '.\nFix: pnpm agent help'
    );
  };
  if (
    !isLive(command) ||
    (values.task !== undefined && !values.task.trim()) ||
    Object.keys(values).some(
      (k) => !['task', 'json', ...COMMANDS[command]].includes(k)
    )
  )
    usage();
  const identity = sessionFromEnv({
    ...d.env,
    CODEX_THREAD_ID: d.env.CODEX_THREAD_ID || d.env.CODEX_SESSION_ID,
  });
  const task =
    values.task !== undefined
      ? resolveTaskName(d.rootDir, values.task, identity)
      : currentTask(d.rootDir, identity);
  const dir = directory(d.rootDir, task);
  const agent = sessionHarness(d.env) ?? 'terminal';
  const caller = agent + '-' + digest(JSON.stringify(identity));
  const [target, ...rest] = positionals;
  const name = command === 'start' ? values.name : target;
  const text = () => {
    const content = messageText(
      rest.length === 1 && rest[0] === '-' ? d.readStdin(true) : rest.join(' ')
    );
    if (scrubSecrets(content, envSecrets(d.env)) !== content)
      throw new Error('Refused sensitive input.');
    return content;
  };
  const rpc = (
    /** @type {string} */ dest,
    /** @type {string} */ op,
    id = '',
    body = ''
  ) => request(dir, dest, { op, id, text: body, caller });
  async function dispatch() {
    if (command === 'sessions' || values.all) {
      if (positionals.length) usage();
      const names = list(dir);
      if (values.all) {
        const results = await Promise.allSettled(
          names.map((n) => rpc(n, 'stop'))
        );
        const failed = names.filter((_, i) => results[i].status === 'rejected');
        if (failed.length)
          throw new Error('Could not stop: ' + failed.join(', '));
        return { stopped: names };
      }
      return {
        sessions: await Promise.all(
          names.map((n) =>
            rpc(n, 'status').catch(() => ({ name: n, status: 'unavailable' }))
          )
        ),
      };
    }
    if (!name || !target) return usage();
    checkedName(name);
    if (command === 'start' || command === 'attach') {
      const attached = command === 'attach';
      if (
        rest.length ||
        (!attached && !ALL_AGENTS.includes(/** @type {any} */ (target)))
      )
        usage();
      if (attached && !identity)
        throw new Error(
          'Attach from a harness or set TASK_SESSION to an explicit local session id.'
        );
      if (values.bin !== undefined && !values.bin.trim()) usage();
      return launch(
        {
          name,
          agent: attached ? agent : target,
          owner: caller,
          cwd: d.rootDir,
          dir,
          attached,
          bin: values.bin,
          limit: bound(values['max-turns'], 20, 100),
          idleMs: bound(values['idle-min'], 15, 120) * 60000,
          timeoutMs: bound(values['timeout-min'], 5, 30) * 60000,
        },
        d.env
      );
    }
    if (command === 'inbox' && values.wait) {
      if (rest.length) usage();
      const end = Date.now() + bound(values['timeout-min'], 1, 30) * 60000;
      for (;;) {
        const result = await rpc(name, 'inbox');
        if (result.messages.length || Date.now() >= end) return result;
        await delay(500);
      }
    }
    if (command === 'send' || command === 'wait') {
      let id = rest[0];
      if (command === 'send') {
        const receipt = await rpc(name, 'send', '', text());
        if (!values.wait) return receipt;
        id = receipt.id;
      } else if (rest.length !== 1) usage();
      for (;;) {
        const result = await rpc(name, 'result', id);
        if (result.state === 'replied') return result;
        if (result.state === 'authentication-required')
          throw new Error(
            'Agent authentication required. Sign in to the harness and restart this session.'
          );
        if (!['queued', 'delivered'].includes(result.state))
          throw new Error(
            'Message ' +
              id +
              ' ended with state ' +
              result.state +
              '. No automatic retry.'
          );
        await delay(250);
      }
    }
    if (command === 'reply') {
      const id = rest.shift();
      return rpc(name, command, id, text());
    }
    if (rest.length || values['timeout-min'] !== undefined) usage();
    return rpc(name, command);
  }
  const result = await dispatch();
  d.log(values.json ? JSON.stringify(result) : formatLive(result));
  return result;
}

/** @param {any} result */
function formatLive(result) {
  if (result.answer !== undefined) return result.answer;
  if (result.stopped)
    return result.stopped.length
      ? 'Stopped ' + result.stopped.join(', ')
      : 'No live sessions.';
  if (result.messages)
    return (
      result.messages
        .map((/** @type {any} */ m) => m.id + ' from ' + m.from + '\n' + m.text)
        .join('\n') || 'Inbox empty.'
    );
  if (result.id) return result.state + ' ' + result.id;
  const rows = result.sessions ?? [result];
  if (!rows.length) return 'No live sessions.';
  return [
    'NAME\tAGENT\tMODE\tSTATUS\tTURNS\tPENDING',
    ...rows.map((/** @type {any} */ r) =>
      [
        r.name,
        r.agent,
        r.mode,
        r.status,
        r.limit ? r.turns + '/' + r.limit : '',
        r.pending,
      ].join('\t')
    ),
  ].join('\n');
}
