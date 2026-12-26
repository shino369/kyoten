/**
 * One outstanding turn per process. Only correlated final assistant text
 * leaves this adapter. Never propagate tool requests or diagnostic frames.
 * @param {string} agent
 * @param {string} cwd
 * @param {(frame: object) => void} write
 */
export function conversation(agent, cwd, write) {
  const acp = agent === 'dsh';
  const codex = agent === 'codex';
  let id = 0;
  let session = '';
  let turnId = '';
  let text = '';
  let phase = 'idle';
  /** @type {{resolve:(value:string)=>void, reject:(error:Error)=>void} | undefined} */
  let pending;

  /** @returns {Promise<string>} */
  function next() {
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
    });
  }

  /** @param {string} method @param {object} params */
  function request(method, params) {
    phase = method;
    write({ ...(acp ? { jsonrpc: '2.0' } : {}), id: ++id, method, params });
  }

  /** @param {string} message */
  function fail(message) {
    pending?.reject(new Error(message));
    pending = undefined;
  }

  /** @param {unknown} answer */
  function finish(answer) {
    if (typeof answer !== 'string' || !answer.trim())
      return fail('Agent turn failed or returned no answer.');
    pending?.resolve(answer);
    pending = undefined;
  }

  function start() {
    if (!acp && !codex) return Promise.resolve('');
    const ready = next();
    request('initialize', {
      clientInfo: { name: 'kyoten', version: '1.0' },
      ...(acp
        ? { protocolVersion: 1, clientCapabilities: {} }
        : { capabilities: {} }),
    });
    return ready;
  }

  /** @param {string} prompt */
  function turn(prompt) {
    const result = next();
    text = turnId = '';
    if (acp)
      request('session/prompt', {
        sessionId: session,
        prompt: [{ type: 'text', text: prompt }],
      });
    else if (codex)
      request('turn/start', {
        threadId: session,
        input: [{ type: 'text', text: prompt }],
      });
    else if (agent === 'agy')
      write({ event: 'user', message: { content: prompt } });
    else write({ type: 'user', message: { role: 'user', content: prompt } });
    return result;
  }

  /** @param {any} event Parsed NDJSON */
  function receive(event) {
    if (!event || typeof event !== 'object') return;
    const { method, params, result } = event;
    if (
      (acp || codex) &&
      typeof method === 'string' &&
      (typeof event.id === 'string' || typeof event.id === 'number')
    ) {
      const reply =
        acp && method === 'session/request_permission'
          ? { result: { outcome: { outcome: 'cancelled' } } }
          : {
              error: {
                code: -32601,
                message: 'Unavailable in a read-only conversation',
              },
            };
      write({ ...(acp ? { jsonrpc: '2.0' } : {}), id: event.id, ...reply });
      return;
    }
    if (!pending) return;
    if (!acp && !codex) {
      if (agent === 'agy') {
        if (event.event === 'result')
          finish(result?.status === 'SUCCESS' && result.response);
      } else if (event.type === 'result') {
        if (
          event.is_error &&
          typeof result === 'string' &&
          /not logged in|please run \/login/i.test(result)
        )
          return fail('Agent authentication required.');
        finish(!event.is_error && event.subtype === 'success' && result);
      }
      return;
    }
    if (event.id === id) {
      if (event.error || !result) return fail('Agent rejected ' + phase + '.');
      if (phase === 'initialize') {
        if (acp) request('session/new', { cwd, mcpServers: [] });
        else {
          write({ method: 'initialized' });
          request('config/read', { cwd });
        }
      } else if (phase === 'config/read') {
        // Codex merges tables, so an empty mcp_servers override leaves
        // inherited entries enabled. Disable each server on this thread.
        const { config } = result;
        const { mcp_servers: servers = {} } = config ?? {};
        if (
          !config ||
          typeof config !== 'object' ||
          Array.isArray(config) ||
          !servers ||
          typeof servers !== 'object' ||
          Array.isArray(servers) ||
          Object.keys(servers).some((name) => !/^[\w-]+$/.test(name))
        )
          return fail('Invalid Codex MCP configuration.');
        request('thread/start', {
          cwd,
          sandbox: 'read-only',
          approvalPolicy: 'never',
          ephemeral: true,
          config: Object.fromEntries(
            Object.keys(servers).map((name) => [
              'mcp_servers.' + name + '.enabled',
              false,
            ])
          ),
        });
      } else if (phase === 'session/new' || phase === 'thread/start') {
        session = acp ? result.sessionId : result.thread?.id;
        finish(session);
      } else if (acp) finish(result.stopReason === 'end_turn' && text);
      else {
        turnId = result.turn?.id;
        if (!turnId) fail('Missing Codex turn id.');
      }
      return;
    }
    if (acp) {
      if (method !== 'session/update' || params?.sessionId !== session) return;
      const update = params.update;
      if (
        update?.sessionUpdate === 'agent_message_chunk' &&
        update.content?.type === 'text'
      ) {
        if (typeof update.content.text !== 'string')
          return fail('Invalid ACP text chunk.');
        text += update.content.text;
        if (Buffer.byteLength(text) > 65536)
          fail('Reply exceeded the live session limit.');
      }
    } else if (turnId && params?.threadId === session) {
      if (
        method === 'item/completed' &&
        params.turnId === turnId &&
        params.item?.type === 'agentMessage'
      )
        text = params.item.text;
      if (method === 'turn/completed' && params.turn?.id === turnId)
        finish(params.turn.status === 'completed' && text);
    }
  }
  return { start, turn, receive, fail };
}
