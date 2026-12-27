import { conversation } from '../protocol.js';

function setup(agent = 'agy') {
  /** @type {any[]} */
  const sent = [];
  const client = conversation(agent, '/work', (value) => sent.push(value));
  return { ...client, sent, next: () => sent.shift() };
}

describe('live agent protocols', () => {
  test.each(['agy', 'claude'])(
    '%s keeps the input open and emits only final text',
    async (agent) => {
      const c = setup(agent);
      await c.start();
      for (const prompt of ['hello', 'again']) {
        const answer = c.turn(prompt);
        expect(c.next().message.content).toEqual(prompt);
        c.receive({ type: 'assistant', content: 'internal' });
        c.receive({ method: 'tool', id: 17 });
        c.receive({ event: 'step_update', step_update: { step_type: 'tool' } });
        c.receive(
          agent === 'agy'
            ? { event: 'result', result: { status: 'SUCCESS', response: 'ok' } }
            : { type: 'result', subtype: 'success', result: 'ok' }
        );
        expect(await answer).toBe('ok');
      }
      expect(c.sent).toEqual([]);
    }
  );

  test('DSH creates one ACP session and refuses permissions and unsolicited work', async () => {
    const c = setup('dsh');
    const started = c.start();
    expect(c.next().method).toBe('initialize');
    c.receive({ id: 1, result: { protocolVersion: 1 } });
    expect(c.next()).toMatchObject({
      method: 'session/new',
      params: { cwd: '/work', mcpServers: [] },
    });
    c.receive({ id: 2, result: { sessionId: 'session' } });
    await started;
    const answer = c.turn('hi');
    expect(c.next()).toMatchObject({
      method: 'session/prompt',
      params: { sessionId: 'session' },
    });
    c.receive({ method: 'session/request_permission', id: 3 });
    expect(c.next().result.outcome.outcome).toBe('cancelled');
    c.receive({ method: 'fs/write_text_file', id: 4 });
    expect(c.next().error).toBeTruthy();
    for (const [sessionId, sessionUpdate, text] of [
      ['other', 'agent_message_chunk', 'wrong'],
      ['session', 'agent_thought_chunk', 'hidden'],
      ['session', 'agent_message_chunk', 'a'],
      ['session', 'agent_message_chunk', 'b'],
    ])
      c.receive({
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate, content: { type: 'text', text } },
        },
      });
    c.receive({ id: 3, result: { stopReason: 'end_turn' } });
    expect(await answer).toBe('ab');
  });

  test('Codex correlates thread and turn, ignoring unrelated events and tools', async () => {
    const c = setup('codex');
    const started = c.start();
    expect(c.next().method).toBe('initialize');
    c.receive({ id: 1, result: {} });
    expect(c.next().method).toBe('initialized');
    expect(c.next().method).toBe('config/read');
    c.receive({
      id: 2,
      result: {
        config: {
          mcp_servers: {
            example: { enabled: true },
            other: { enabled: false },
          },
        },
      },
    });
    expect(c.next().params).toMatchObject({
      config: {
        'mcp_servers.example.enabled': false,
        'mcp_servers.other.enabled': false,
      },
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ephemeral: true,
    });
    c.receive({ id: 3, result: { thread: { id: 'thread' } } });
    await started;
    for (const turnId of ['a', 'b']) {
      const answer = c.turn('next');
      const req = c.next();
      expect(req.params.threadId).toBe('thread');
      c.receive({ id: 99, error: {} });
      c.receive({ id: req.id, result: { turn: { id: turnId } } });
      const params = { threadId: 'thread', turnId };
      const item = { type: 'agentMessage', text: 'final' };
      c.receive({ method: 'item/completed', params: { ...params, item } });
      c.receive({
        method: 'item/completed',
        params: { ...params, item: { type: 'reasoning', text: 'private' } },
      });
      c.receive({
        method: 'item/completed',
        params: {
          ...params,
          turnId: 'other',
          item: { ...item, text: 'wrong' },
        },
      });
      c.receive({
        method: 'turn/completed',
        params: { ...params, turn: { id: 'other' } },
      });
      c.receive({
        method: 'turn/completed',
        params: { ...params, turn: { id: turnId, status: 'completed' } },
      });
      expect(await answer).toBe('final');
    }
  });

  test.each([
    ['claude', { type: 'result', is_error: true, result: 'not an answer' }],
    [
      'agy',
      {
        event: 'result',
        result: { status: 'FAILURE', response: 'not an answer' },
      },
    ],
    ['agy', { event: 'result', result: { status: 'SUCCESS', response: '' } }],
  ])('rejects a failed or empty %s result', async (agent, event) => {
    const c = setup(String(agent));
    await c.start();
    const result = c.turn('test');
    c.receive(event);
    await expect(result).rejects.toThrow(/turn/i);
  });
});

test.each([true, [], { mcp_servers: null }])(
  'Codex refuses an unreadable effective configuration %#',
  async (config) => {
    const c = setup('codex');
    const ready = c.start();
    c.receive({ id: 1, result: {} });
    c.receive({ id: 2, result: { config } });
    await expect(ready).rejects.toThrow(/MCP/);
  }
);

test('Codex rejects a malformed MCP configuration before starting the live thread', async () => {
  const c = setup('codex');
  const ready = c.start();
  c.receive({ id: 1, result: {} });
  c.receive({ id: 2, result: { config: { mcp_servers: { 'bad.name': {} } } } });
  await expect(ready).rejects.toThrow(/MCP/);
  expect(c.sent.map((frame) => frame.method)).not.toContain('thread/start');
});

test('a rejected setup and a missing turn id fail promptly', async () => {
  const refused = setup('dsh');
  const start = refused.start();
  refused.receive({ id: 1, error: { message: 'sensitive' } });
  await expect(start).rejects.toThrow('Agent rejected initialize');
  const c = setup('codex');
  const ready = c.start();
  c.receive({ id: 1, result: {} });
  c.receive({ id: 2, result: { config: {} } });
  c.receive({ id: 3, result: { thread: { id: 'one' } } });
  await ready;
  c.receive(null);
  c.receive({ method: 'unused' });
  c.receive({ method: 'item/commandExecution/requestApproval', id: 5 });
  expect(c.sent.at(-1).error).toBeTruthy();
  const turn = c.turn('message');
  c.receive({ id: 4, result: {} });
  await expect(turn).rejects.toThrow(/turn id/);
});
test('ACP rejects a malformed text chunk instead of returning the word undefined', async () => {
  const c = setup('dsh');
  const ready = c.start();
  c.receive({ id: 1, result: {} });
  c.receive({ id: 2, result: { sessionId: 'session' } });
  await ready;
  const answer = c.turn('hello');
  c.receive({
    method: 'session/update',
    params: {
      sessionId: 'session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text' },
      },
    },
  });
  c.receive({ id: 3, result: { stopReason: 'end_turn' } });
  await expect(answer).rejects.toThrow(/text/);
});

test('ACP rejects an excessively large streamed reply', async () => {
  const c = setup('dsh');
  const ready = c.start();
  c.receive({ id: 1, result: {} });
  c.receive({ id: 2, result: { sessionId: 'session' } });
  await ready;
  const answer = c.turn('hello');
  c.receive({
    method: 'session/update',
    params: {
      sessionId: 'session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'あ'.repeat(21846) },
      },
    },
  });
  await expect(answer).rejects.toThrow(/limit/);
});

test('Claude login errors become a safe, actionable diagnostic', async () => {
  const client = setup('claude');
  const turn = client.turn('hi');
  client.receive({
    type: 'result',
    is_error: true,
    result: 'Not logged in. Private diagnostic.',
  });
  await expect(turn).rejects.toThrow(/^Agent authentication required\.$/);
});
