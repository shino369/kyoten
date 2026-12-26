import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AGY_READ_SETTINGS,
  CLAUDE_ISOLATION_SETTINGS,
  agentChildEnv,
} from '../loop/adapters.js';
import { prepareAgentExecution, scrubSecrets } from '../loop/dscc.js';
import { INNER_LOOP_ENV } from '../task/loop.js';
import { commandFor } from '../tools/registry.js';
import { resolveCommand } from '../spawn.js';
import { conversation } from './protocol.js';

/** @param {string} agent @param {string} settings */
export function liveArgs(agent, settings) {
  switch (agent) {
    case 'agy':
      return [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--settings',
        settings,
      ];
    case 'claude':
      return [
        '-p',
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--no-session-persistence',
        '--disable-slash-commands',
        '--strict-mcp-config',
        '--settings',
        settings,
        '--permission-mode',
        'plan',
        '--tools',
        'Read,Glob,Grep',
      ];
    case 'codex':
      return [
        'app-server',
        '--stdio',
        '-c',
        'sandbox_mode=read-only',
        '-c',
        'approval_policy=never',
        '-c',
        'web_search=disabled',
        '--disable',
        'multi_agent',
        '--disable',
        'hooks',
        '--disable',
        'plugins',
      ];
    case 'dsh':
      return [
        '--profile',
        'acp',
        '--patch',
        fileURLToPath(new URL('./dsh-live.patch.yml', import.meta.url)),
      ];
    default:
      throw new Error('Unsupported live agent.');
  }
}

/** Resolve system tools from the worker's Windows installation, never the agent's PATH.
 * @param {'cmd.exe'|'taskkill.exe'} name */
function windowsTool(name) {
  return path.win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    name
  );
}

/** Only terminate a process group started here. Never signal a PID from disk.
 * @param {Pick<import('node:child_process').ChildProcess,'pid'|'exitCode'|'signalCode'|'kill'>} child
 * @param {NodeJS.Platform} platform */
export function stopTree(child, platform = process.platform) {
  if (!child.pid) return;
  const exited = child.exitCode !== null || child.signalCode !== null;
  if (platform === 'win32') {
    if (exited) return;
    const kill = windowsTool('taskkill.exe');
    spawnSync(kill, ['/pid', String(child.pid), '/t', '/f'], {
      windowsHide: true,
      timeout: 3000,
      stdio: 'ignore',
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      /* The group may have exited while closing stdin. */
    }
  }
  if (!exited) child.kill('SIGKILL');
}

/** @param {{agent:string,cwd:string,bin?:string,env:NodeJS.ProcessEnv,onExit:(message:string)=>void,signal?:AbortSignal}} options */
export async function openTransport({ agent, cwd, bin, env, onExit, signal }) {
  const label = /** @type {import('../loop/adapters.js').AgentName} */ (
    agent === 'dscc' ? 'claude' : agent
  );
  const [exe, ...prefix] = bin
    ? bin.trim().split(/\s+/)
    : (commandFor(cwd, label) ?? [label]);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoten-live-'));
  const settings = path.join(temp, 'settings.json');
  const clean = () =>
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  try {
    const args = [...prefix, ...liveArgs(label, settings)];
    if (label === 'claude' || label === 'agy')
      fs.writeFileSync(
        settings,
        label === 'agy' ? AGY_READ_SETTINGS : CLAUDE_ISOLATION_SETTINGS,
        { mode: 0o600 }
      );
    const execution = prepareAgentExecution({
      agent,
      env,
      command: { agent: label, bin: exe, args },
    });
    const childEnv = /** @type {NodeJS.ProcessEnv} */ (
      agentChildEnv(label, execution.env)
    );
    for (const key of Object.keys(childEnv)) {
      if (
        ['TASK_SESSION', 'TASK_AGENT', INNER_LOOP_ENV].includes(
          key.toUpperCase()
        )
      )
        delete childEnv[key];
    }
    childEnv.TASK_AGENT = agent;
    childEnv[INNER_LOOP_ENV] = 'off';
    if (label === 'dsh') childEnv.DSH_PERMISSION_MODE = 'read-only';
    // Only the shared resolver may build a quoted .cmd/.bat invocation. Pin
    // its interpreter to the worker's system directory, not a custom ComSpec.
    const spec = resolveCommand(exe, args, {
      env:
        process.platform === 'win32'
          ? { ...childEnv, ComSpec: windowsTool('cmd.exe') }
          : childEnv,
    });
    const child = spawn(spec.bin, spec.args, {
      shell: false,
      cwd,
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      windowsVerbatimArguments: spec.options.windowsVerbatimArguments,
    });
    let closed = false;
    const client = conversation(label, cwd, (frame) =>
      child.stdin.write(JSON.stringify(frame) + '\n')
    );
    /** @type {Promise<void> | undefined} */
    let stopping;
    const stop = () => (stopping ??= shutdown());
    async function shutdown() {
      closed = true;
      client.fail('Session closed.');
      const ended = once(child, 'close').catch(() => {});
      // Windows taskkill needs the launcher alive to walk its descendants.
      // A POSIX group outlives its leader and can be stopped after EOF.
      if (process.platform === 'win32') stopTree(child);
      child.stdin.end();
      if (process.platform !== 'win32') {
        await Promise.race([ended, delay(300, undefined, { ref: false })]);
        stopTree(child);
      }
      await Promise.race([ended, delay(2000, undefined, { ref: false })]);
      clean();
    }
    /** @param {string} message */
    function fail(message) {
      if (closed) return;
      client.fail(message);
      onExit(message);
      void stop();
    }
    child.once('exit', () => fail('Agent exited unexpectedly.'));
    child.stdin.on('error', () => fail('Agent input closed.'));
    child.stderr.resume();
    let buffer = '';
    child.stdout.setEncoding('utf8').on('data', (part) => {
      if (closed) return;
      buffer += part;
      if (buffer.length > 4 * 1024 * 1024)
        return fail('Agent frame too large.');
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        try {
          client.receive(JSON.parse(line));
        } catch {
          return fail('Invalid agent output.');
        }
      }
    });
    await once(child, 'spawn');
    signal?.addEventListener('abort', () => void stop(), { once: true });
    child.on('error', () => fail('Agent process failed.'));
    const timer = setTimeout(() => fail('Agent startup timed out.'), 30000);
    try {
      if (signal?.aborted) throw new Error('Session stopped at startup.');
      await client.start();
      if (closed) throw new Error('Agent exited at startup.');
    } catch (error) {
      await stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return {
      stop,
      async turn(/** @type {string} */ prompt) {
        if (closed) throw new Error('Session closed.');
        if (scrubSecrets(prompt, execution.secrets) !== prompt)
          throw new Error('Refused sensitive input.');
        const answer = await client.turn(prompt);
        return scrubSecrets(answer, execution.secrets);
      },
    };
  } catch (error) {
    clean();
    throw error;
  }
}
