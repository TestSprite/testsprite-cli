import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeProfile } from '../lib/credentials.js';
import type { FetchImpl } from '../lib/http.js';
import type { Git } from '../lib/conversation/change.js';
import { rememberConversation, resolveConversationId } from '../lib/conversation/context.js';
import type { Conversation } from '../lib/conversation/types.js';
import { resultLine } from '../../test/helpers/result-list.js';
import { runListing } from '../../test/helpers/project-run.js';
import { InterruptError } from '../lib/errors.js';
import { createConversationCommands, type ConversationDeps } from './conversation.js';

interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
  query: Record<string, string>;
}

const PLAN: Conversation['proposal'] = {
  id: 'card-1',
  kind: 'plan',
  summary: '1 new test',
  plan: {
    added: [
      {
        ref: '1',
        useCase: 'Checkout',
        title: 'Apply a coupon',
        priority: 'High',
        description: 'From the PRD.',
        steps: [],
      },
    ],
    changed: [],
    removed: [],
  },
};

function conversation(over: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c1',
    projectId: 'p1',
    title: null,
    portalUrl: 'https://portal/p1/agent/c1',
    state: 'replied',
    model: 'claude-opus-5-5',
    lastSeq: 7,
    events: [],
    proposal: null,
    reply: 'Done.',
    ...over,
  };
}

/** A backend that answers each route with what the test hands it. */
function backend(
  routes: Record<string, (body: unknown, query: Record<string, string>) => unknown>,
) {
  const calls: Call[] = [];
  const fetchImpl: FetchImpl = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url instanceof Request ? url.url : String(url));
    const query = Object.fromEntries(searchParams);
    const path = pathname.replace(/^\/api\/cli\/v1/, '');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body;
    calls.push({
      method,
      path,
      body,
      headers: (init.headers ?? {}) as Record<string, string>,
      query,
    });
    const handler = routes[`${method} ${path}`];
    if (!handler) {
      return Response.json(
        { statusCode: 404, error: 'Not Found', message: `Cannot ${method} ${path}` },
        { status: 404 },
      );
    }
    return new Response(JSON.stringify(handler(body, query) ?? {}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, fetchImpl };
}

const noRepo: Git = () => ({ ok: false, stdout: '' });

let deps: Omit<ConversationDeps, 'fetchImpl'>;
let stdout: string[];
let stderr: string[];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-conversation-'));
  const credentialsPath = join(dir, 'credentials');
  writeProfile('default', { apiKey: 'sk-user-abc' }, { path: credentialsPath });
  stdout = [];
  stderr = [];
  deps = {
    env: {},
    credentialsPath,
    cwd: dir,
    git: noRepo,
    interactive: false,
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
    sleep: async () => {},
  };
});

async function run(argv: string[], fetchImpl: ConversationDeps['fetchImpl']): Promise<void> {
  const program = new Command()
    .exitOverride()
    .option('--output <mode>', '', 'text')
    .option('--profile <name>')
    .option('--endpoint-url <url>')
    .option('--debug')
    .option('--verbose')
    .option('--request-timeout <seconds>');
  for (const command of createConversationCommands({ ...deps, fetchImpl })) {
    program.addCommand(command.exitOverride());
  }
  await program.parseAsync(['node', 'testsprite', ...argv]);
}

describe('testsprite plan', () => {
  describe('when the first message fails', () => {
    const routes = {
      'GET /projects/p1/env': () => ({ environments: [] }),
      'GET /projects/p1/conversations': () => ({ conversations: [] }),
      'POST /projects/p1/conversations': () => ({
        id: 'c1',
        portalUrl: 'https://portal/c1',
        model: 'm',
      }),
    };
    const failingSend = (fail: () => Response | never): ConversationDeps['fetchImpl'] => {
      const { fetchImpl } = backend(routes);
      return async (url, init = {}) =>
        String(url instanceof Request ? url.url : url).endsWith('/conversations/c1/messages')
          ? fail()
          : fetchImpl(url, init);
    };

    it('keeps the conversation it started when the message got no answer', async () => {
      let sends = 0;
      await expect(
        run(
          ['plan', 'cover', 'coupons', '--project', 'p1'],
          failingSend(() => {
            sends++;
            throw new Error('ECONNRESET');
          }),
        ),
      ).rejects.toMatchObject({ exitCode: 10 });
      expect(sends).toBe(1);
      expect(resolveConversationId(undefined, 'p1', { root: deps.cwd! })).toBe('c1');
      expect(stderr.join('\n')).toContain(
        'The request may have reached the agent. Check it with testsprite status --project p1: https://portal/c1',
      );
    });

    it('does not keep a conversation whose message the server refused', async () => {
      await expect(
        run(
          ['plan', 'cover', 'coupons', '--project', 'p1'],
          failingSend(() =>
            Response.json(
              {
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'bad message',
                  nextAction: '',
                  requestId: 'r1',
                  details: {},
                },
              },
              { status: 400 },
            ),
          ),
        ),
      ).rejects.toMatchObject({ exitCode: 5 });
      expect(() => resolveConversationId(undefined, 'p1', { root: deps.cwd! })).toThrow(
        /No conversation was started/,
      );
      expect(stderr.join('\n')).not.toContain('may have reached the agent');
    });
  });

  it('starts a conversation, tells the agent a coding agent is calling, and follows it', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/env': () => ({
        environments: [
          {
            name: 'default',
            url: 'https://shop.example.com',
            isDefault: true,
            accounts: [{ name: 'main', signIn: 'manual' }],
          },
        ],
      }),
      'GET /projects/p1/conversations': () => ({
        conversations: [
          {
            id: 'c0',
            title: 'older',
            state: 'proposed',
            lastMessageAt: '2026-01-01T00:00:00.000Z',
            portalUrl: 'https://portal/c0',
          },
        ],
      }),
      'POST /projects/p1/conversations': () => ({
        id: 'c1',
        portalUrl: 'https://portal/c1',
        model: 'm',
      }),
      'POST /projects/p1/conversations/c1/messages': () => ({ seq: 1 }),
      'GET /projects/p1/conversations/c1': () =>
        conversation({
          state: 'proposed',
          proposal: PLAN,
          events: [{ seq: 3, at: '', kind: 'activity', text: 'Opening a browser' }],
        }),
    });
    await run(['plan', 'cover', 'coupons', '--project', 'p1'], fetchImpl);

    expect(
      calls.find(c => c.method === 'POST' && c.path === '/projects/p1/conversations')!.body,
    ).toEqual({ title: 'cover coupons' });
    const send = calls.find(c => c.path.endsWith('/messages'))!;
    expect(send.body).toEqual({ text: 'cover coupons', brief: { caller: 'agent' } });
    expect(Object.keys(send.headers).map(k => k.toLowerCase())).not.toContain('idempotency-key');
    expect(calls.filter(c => c.method === 'GET').map(c => c.path)).toEqual([
      '/projects/p1/env',
      '/projects/p1/conversations',
      '/projects/p1/conversations/c1',
    ]);
    // The server picks the waiting ones out of every conversation, however old.
    expect(
      calls.find(c => c.path === '/projects/p1/conversations' && c.method === 'GET')!.query,
    ).toMatchObject({ state: 'proposed' });
    expect(stderr).toContain('  · Opening a browser');
    expect(stderr.join('\n')).toContain('The "default" environment has a saved login (main)');
    expect(stderr).toContain('  testsprite status --conversation c0');
    const out = stdout.join('\n');
    expect(out).toContain('Proposed: 1 new test');
    expect(out).toContain('testsprite apply');
  });

  it('counts the conversations that wait on every page the server has', async () => {
    const waiting = (id: string) => ({
      id,
      title: `talk ${id}`,
      state: 'proposed',
      lastMessageAt: '2026-01-01T00:00:00.000Z',
      portalUrl: `https://portal/${id}`,
    });
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations': (_body, query) =>
        query.cursor === 'after-c9'
          ? { conversations: [waiting('c8')], nextToken: null }
          : { conversations: [waiting('c9')], nextToken: 'after-c9' },
      'POST /projects/p1/conversations': () => ({ id: 'c1', portalUrl: 'u', model: 'm' }),
      'POST /projects/p1/conversations/c1/messages': () => ({ seq: 1 }),
      'GET /projects/p1/conversations/c1': () => conversation(),
    });
    await run(['plan', 'x', '--project', 'p1'], fetchImpl);
    expect(
      calls
        .filter(c => c.path === '/projects/p1/conversations' && c.method === 'GET')
        .map(c => c.query),
    ).toEqual([
      { limit: '100', state: 'proposed' },
      { limit: '100', state: 'proposed', cursor: 'after-c9' },
    ]);
    expect(stderr).toContain('  testsprite status --conversation c9');
    expect(stderr).toContain('  testsprite status --conversation c8');
  });

  it('refuses a bad --timeout before starting anything', async () => {
    const { calls, fetchImpl } = backend({});
    await expect(
      run(['plan', 'x', '--project', 'p1', '--timeout', 'soon'], fetchImpl),
    ).rejects.toThrow(/--timeout must be a positive number/);
    expect(calls).toHaveLength(0);
  });

  it('exits 7 when the agent is still working at the deadline', async () => {
    const { fetchImpl } = backend({
      'POST /projects/p1/conversations': () => ({ id: 'c1', portalUrl: 'u', model: 'm' }),
      'POST /projects/p1/conversations/c1/messages': () => ({ seq: 1 }),
      'GET /projects/p1/conversations/c1': () => conversation({ state: 'working', reply: null }),
    });
    let t = 0;
    deps.now = () => (t += 10_000);
    await expect(
      run(['plan', 'x', '--project', 'p1', '--timeout', '15'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 7 });
    expect(stdout.join('\n')).toContain('testsprite status --wait');
  });
});

describe('a project taken from this folder', () => {
  const NOTICE = 'the one last used in this folder; pass --project for another.';
  const planRoutes = (extra: Record<string, (body: unknown) => unknown> = {}) => ({
    'POST /projects/p1/conversations': () => ({
      id: 'c1',
      portalUrl: 'https://portal/c1',
      model: 'm',
    }),
    'POST /projects/p1/conversations/c1/messages': () => ({ seq: 1 }),
    'GET /projects/p1/conversations/c1': () => conversation(),
    ...extra,
  });

  beforeEach(() => rememberConversation(deps.cwd!, 'p1', 'c0'));

  it('plan names it, by name when the server gives one', async () => {
    const { fetchImpl } = backend(planRoutes({ 'GET /projects/p1': () => ({ name: 'Shop' }) }));
    await run(['plan', 'x'], fetchImpl);
    expect(stderr).toContain(`Project: Shop (p1), ${NOTICE}`);
  });

  it('plan names it by id when its name cannot be read', async () => {
    const { fetchImpl } = backend(planRoutes());
    await run(['plan', 'x'], fetchImpl);
    expect(stderr).toContain(`Project: p1, ${NOTICE}`);
  });

  it('says nothing when --project or TESTSPRITE_PROJECT_ID names it, or under --output json', async () => {
    const { calls, fetchImpl } = backend(
      planRoutes({ 'GET /projects/p1': () => ({ name: 'Shop' }) }),
    );
    await run(['plan', 'x', '--project', 'p1'], fetchImpl);
    deps.env = { TESTSPRITE_PROJECT_ID: 'p1' };
    await run(['plan', 'x'], fetchImpl);
    deps.env = {};
    await run(['--output', 'json', 'plan', 'x'], fetchImpl);
    expect(stderr.some(line => line.includes(NOTICE))).toBe(false);
    expect(calls.some(c => c.path === '/projects/p1')).toBe(false);
  });

  it('apply names it before deciding the card; status, which only reads, does not', async () => {
    let reads = 0;
    const { fetchImpl } = backend({
      'GET /projects/p1': () => ({ name: 'Shop' }),
      'GET /projects/p1/conversations/c0': () =>
        reads++ === 0 ? conversation({ state: 'proposed', proposal: PLAN }) : conversation(),
      'POST /projects/p1/conversations/c0/apply': () => ({
        applied: '1 new test',
        ok: true,
        saved: [],
        failed: [],
        tests: ['k11'],
      }),
    });
    await run(['status'], fetchImpl);
    expect(stderr.some(line => line.includes(NOTICE))).toBe(false);
    await run(['apply'], fetchImpl);
    expect(stderr).toContain(`Project: Shop (p1), ${NOTICE}`);
  });

  it('stop names it by id and sends the stop without waiting on a name lookup', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1': () => ({ name: 'Shop' }),
      'POST /projects/p1/conversations/c0/stop': () => ({ stopped: true }),
    });
    await run(['stop'], fetchImpl);
    expect(stderr).toContain(`Project: p1, ${NOTICE}`);
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
      'POST /projects/p1/conversations/c0/stop',
    ]);
  });

  it('keeps the notice on one line whatever the name holds', async () => {
    const { fetchImpl } = backend(
      planRoutes({ 'GET /projects/p1': () => ({ name: 'Shop\nsecond line' }) }),
    );
    await run(['plan', 'x'], fetchImpl);
    const notice = stderr.filter(line => line.includes(NOTICE));
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain('(p1), the one last used in this folder');
    expect(notice[0]).not.toContain('\n');
  });
});

describe('testsprite apply', () => {
  it('applies only what is named, then follows the agent', async () => {
    let reads = 0;
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        reads++ === 0 ? conversation({ state: 'proposed', proposal: PLAN }) : conversation(),
      'POST /projects/p1/conversations/c1/apply': () => ({
        applied: '1 new test',
        ok: true,
        saved: [{ path: '/t.md', detail: 'created CHK-011' }],
        failed: [],
        tests: ['k11'],
      }),
    });
    await run(
      ['apply', '--exclude', '2,CHK-9', '--project', 'p1', '--conversation', 'c1'],
      fetchImpl,
    );
    const apply = calls.find(c => c.path.endsWith('/apply'))!;
    expect(apply.body).toEqual({ card: 'card-1', exclude: ['2', 'CHK-9'] });
    expect(Object.keys(apply.headers).map(k => k.toLowerCase())).not.toContain('idempotency-key');
    expect(stderr.join('\n')).toContain('✓ created CHK-011');
    expect(stdout.join('\n')).toContain('The agent replied.');
    expect(stdout.join('\n')).toContain('testsprite run k11 --wait');
  });

  it.each([
    [
      { id: 'env-2', name: 'local', isDefault: false },
      "testsprite run k11 --env 'local' --wait",
      'on local, where it explored them',
    ],
    [
      { id: 'env-1', name: 'local', isDefault: true },
      'testsprite run k11 --wait',
      'on local, where it explored them',
    ],
    [undefined, 'testsprite run k11 --wait', '(--env <name> when it is not the default)'],
  ])(
    'runs what it saved on the environment the card says it was explored on (%o)',
    async (environment, command, why) => {
      let reads = 0;
      const { fetchImpl } = backend({
        'GET /projects/p1/conversations/c1': () =>
          reads++ === 0
            ? conversation({
                state: 'proposed',
                proposal: {
                  ...PLAN!,
                  plan: { ...PLAN!.plan!, ...(environment ? { environment } : {}) },
                },
              })
            : conversation(),
        'POST /projects/p1/conversations/c1/apply': () => ({
          applied: '1 new test',
          ok: true,
          saved: [{ path: '/t.md', detail: 'created CHK-011' }],
          failed: [],
          tests: ['k11'],
        }),
      });
      await run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl);
      const out = stdout.join('\n');
      expect(out).toContain(command);
      expect(out).toContain(why);
    },
  );

  it('waits for a run it started, then hands the results to the agent', async () => {
    let reads = 0;
    let reports = 0;
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () => {
        reads += 1;
        if (reads === 1) {
          return conversation({
            state: 'proposed',
            proposal: { id: 'card-1', kind: 'run', summary: 'Run 1 test', run: { tests: ['k1'] } },
          });
        }
        if (reads === 2) return conversation({ lastSeq: 5, reply: 'Started; write when it ends.' });
        return conversation({
          lastSeq: 9,
          reply: 'One real bug.',
          events: [{ seq: 9, at: '', kind: 'message', from: 'agent', text: 'One real bug.' }],
        });
      },
      'POST /projects/p1/conversations/c1/apply': () => ({
        applied: 'Run 1 test',
        ok: true,
        run: { runId: 'e1', tests: ['k1'] },
      }),
      'GET /results': () =>
        runListing({ runId: 'e1', projectId: 'p1', status: 'finished', cancelled: false }, []),
      'GET /tests/executions/e1/report': () =>
        reports++ === 0 ? { ready: false, retryAfterSeconds: 1 } : { ready: true },
      'POST /projects/p1/conversations/c1/messages': () => ({ seq: 6 }),
    });
    await run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl);
    const told = calls.find(c => c.path.endsWith('/messages'))!;
    expect(told.body).toEqual({ text: 'The run e1 has finished. Go through its results.' });
    expect(reports).toBe(0);
    expect(stderr.join('\n')).toContain('One real bug.');
    expect(stdout.join('\n')).toContain('The agent replied.');
  });

  // The backend names the launch of a run the agent started `executionId`;
  // `apply` prints it as the run's `runId`.
  describe('a run the proposal started', () => {
    const RUN_CARD = {
      id: 'card-1',
      kind: 'run' as const,
      summary: 'Run 1 test',
      run: { tests: ['k1'] },
    };
    const started = (
      ready = true,
      config: { listing?: () => unknown; afterApply?: () => void } = {},
    ) => {
      let reads = 0;
      return backend({
        'GET /projects/p1/conversations/c1': () =>
          reads++ === 0
            ? conversation({ state: 'proposed', proposal: RUN_CARD })
            : conversation({ lastSeq: 5 + reads, reply: 'One real bug.' }),
        'POST /projects/p1/conversations/c1/apply': () => {
          config.afterApply?.();
          return {
            applied: 'Run 1 test',
            ok: true,
            run: { runId: 'e1', tests: ['k1'] },
          };
        },
        'GET /results': () =>
          config.listing?.() ??
          runListing(
            {
              runId: 'e1',
              projectId: 'p1',
              status: ready ? 'finished' : 'running',
              cancelled: false,
            },
            [],
          ),
        'GET /tests/executions/e1/report': () => (ready ? { ready: true } : { ready: false }),
        'POST /projects/p1/conversations/c1/messages': () => ({ seq: 6 }),
      });
    };
    const APPLIED = { applied: 'Run 1 test', ok: true, run: { runId: 'e1', tests: ['k1'] } };

    it('apply prints run <runId> and JSON applied.run.runId', async () => {
      await run(['apply', '--project', 'p1', '--conversation', 'c1'], started().fetchImpl);
      expect(stderr).toContain('Applied: Run 1 test\n  Run started: 1 test (run e1).');
      expect(stderr).toContain('Waiting for run e1 to finish…');

      stdout.length = 0;
      stderr.length = 0;
      await run(
        ['apply', '--project', 'p1', '--conversation', 'c1', '--output', 'json'],
        started().fetchImpl,
      );
      expect(JSON.parse(stdout.join('\n')).applied).toEqual(APPLIED);
      expect([...stdout, ...stderr].join('\n')).not.toContain('executionId');
    });

    it('--no-wait prints the same applied.run.runId', async () => {
      await run(
        ['apply', '--project', 'p1', '--conversation', 'c1', '--no-wait', '--output', 'json'],
        started().fetchImpl,
      );
      expect(JSON.parse(stdout.join('\n')).applied).toEqual(APPLIED);
    });

    it('a run still going at the deadline: the partial names it the same way', async () => {
      vi.useFakeTimers();
      deps.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const pending = run(
        ['apply', '--project', 'p1', '--conversation', 'c1', '--timeout', '5', '--output', 'json'],
        started(false).fetchImpl,
      ).catch(error => error);
      await vi.advanceTimersByTimeAsync(7_001);
      expect((await pending).exitCode).toBe(7);
      vi.useRealTimers();
      const printed = JSON.parse(stdout.join('\n'));
      expect(printed.applied).toEqual(APPLIED);
      expect(printed.next[0].command).toBe('testsprite run wait e1');
      expect(stdout.join('\n')).not.toContain('executionId');
    });

    it('hands a terminal execution to the agent while its report remains pending', async () => {
      const h = started(false, {
        listing: () =>
          runListing({ runId: 'e1', projectId: 'p1', status: 'finished', cancelled: false }, []),
      });
      await run(
        ['apply', '--project', 'p1', '--conversation', 'c1', '--timeout', '1'],
        h.fetchImpl,
      );
      expect(h.calls.some(c => c.path.endsWith('/report'))).toBe(false);
      expect(h.calls.find(c => c.path.endsWith('/messages'))?.body).toEqual({
        text: 'The run e1 has finished. Go through its results.',
      });
    });

    it('waits through later integration membership before sending the handoff', async () => {
      let reads = 0;
      const h = started(true, {
        listing: () => {
          reads++;
          return runListing(
            {
              runId: 'e1',
              projectId: 'p1',
              status: reads < 3 ? 'running' : 'finished',
              cancelled: false,
            },
            [
              resultLine({ resultId: 'unit', runId: 'e1', testStatus: 'PASSED' }),
              ...(reads === 3
                ? [resultLine({ resultId: 'integration', runId: 'e1', testStatus: 'PASSED' })]
                : []),
            ],
          );
        },
      });
      await run(['apply', '--project', 'p1', '--conversation', 'c1'], h.fetchImpl);
      expect(reads).toBe(3);
      expect(h.calls.findIndex(c => c.path.endsWith('/messages'))).toBeGreaterThan(
        h.calls.map(c => c.path).lastIndexOf('/results'),
      );
    });

    it.each(['cancelled', 'failed'])('reports %s execution without a passing exit', async state => {
      const h = started(true, {
        listing: () =>
          runListing(
            { runId: 'e1', projectId: 'p1', status: 'finished', cancelled: state === 'cancelled' },
            [
              resultLine({
                resultId: 'unit',
                runId: 'e1',
                testStatus: state === 'failed' ? 'FAILED' : 'PASSED',
              }),
            ],
          ),
      });
      await expect(
        run(['apply', '--project', 'p1', '--conversation', 'c1'], h.fetchImpl),
      ).rejects.toMatchObject({ exitCode: 1 });
      expect(h.calls.find(c => c.path.endsWith('/messages'))?.body).toEqual({
        text:
          state === 'cancelled'
            ? 'The run e1 was cancelled. Go through its results.'
            : 'The run e1 has finished. Go through its results.',
      });
    });

    it('preserves an interrupt and applied run without sending a completed handoff', async () => {
      const interrupt = new InterruptError('SIGINT');
      deps.sleep = async () => {
        throw interrupt;
      };
      const h = started(false);
      await expect(
        run(['apply', '--project', 'p1', '--conversation', 'c1', '--output', 'json'], h.fetchImpl),
      ).rejects.toBe(interrupt);
      expect(JSON.parse(stdout.join('\n')).applied.run.runId).toBe('e1');
      expect(h.calls.some(c => c.path.endsWith('/messages'))).toBe(false);
    });

    it('keeps an interactive run wait unbounded until authoritative completion', async () => {
      vi.useFakeTimers();
      try {
        deps.interactive = true;
        deps.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        let reads = 0;
        const h = started(true, {
          listing: () =>
            runListing(
              {
                runId: 'e1',
                projectId: 'p1',
                status: ++reads < 3 ? 'running' : 'finished',
                cancelled: false,
              },
              [],
            ),
        });
        let ended = false;
        const pending = run(['apply', '--project', 'p1', '--conversation', 'c1'], h.fetchImpl).then(
          () => {
            ended = true;
          },
        );
        await vi.advanceTimersByTimeAsync(2000);
        expect(ended).toBe(false);
        await vi.advanceTimersByTimeAsync(4000);
        await pending;
        expect(reads).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses the remaining apply deadline', async () => {
      vi.useFakeTimers();
      try {
        deps.now = () => Date.now();
        deps.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const h = started(false, {
          afterApply: () => {
            vi.setSystemTime(Date.now() + 4000);
          },
        });
        let ended = false;
        const pending = run(
          [
            'apply',
            '--project',
            'p1',
            '--conversation',
            'c1',
            '--timeout',
            '5',
            '--output',
            'json',
          ],
          h.fetchImpl,
        )
          .catch(e => e)
          .then(e => {
            ended = true;
            return e;
          });
        await vi.advanceTimersByTimeAsync(3001);
        expect(ended).toBe(true);
        expect((await pending).exitCode).toBe(7);
        expect(h.calls.some(c => c.path.endsWith('/messages'))).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('an apply that failed prints what the backend said, with no run', async () => {
      const { fetchImpl } = backend({
        'GET /projects/p1/conversations/c1': () =>
          conversation({ state: 'proposed', proposal: RUN_CARD }),
        'POST /projects/p1/conversations/c1/apply': () => ({
          applied: 'Run 1 test',
          ok: false,
          message: 'no credits left',
        }),
      });
      await expect(
        run(['apply', '--project', 'p1', '--conversation', 'c1', '--output', 'json'], fetchImpl),
      ).rejects.toMatchObject({ exitCode: 1 });
      expect(JSON.parse(stdout.join('\n'))).toEqual({
        applied: { applied: 'Run 1 test', ok: false, message: 'no credits left' },
      });
    });
  });

  it('says nothing was saved, why, and where the agent follows up', async () => {
    const { fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: PLAN }),
      'POST /projects/p1/conversations/c1/apply': () => ({
        applied: '1 changed',
        ok: false,
        saved: [],
        failed: [{ path: '/test-cases/CHK-002.md', error: 'description changed in TestSprite' }],
        tests: [],
      }),
    });
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('testsprite status --wait'),
    });
    expect(stderr.join('\n')).toContain('✗ /test-cases/CHK-002.md: description changed');
  });

  it('refuses a card nobody here has seen, even when one waits', async () => {
    const shown = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: PLAN }),
    });
    await run(['status', '--project', 'p1', '--conversation', 'c1'], shown.fetchImpl);
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({
          state: 'proposed',
          proposal: { ...PLAN, id: 'card-2', summary: 'Fix test A, step 4' },
        }),
    });
    await expect(
      run(['apply', '--exclude', '2', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toMatchObject({
      exitCode: 6,
      message: expect.stringContaining('Fix test A, step 4'),
    });
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });

  it('asks the server about a card shown here that was decided elsewhere, and says how', async () => {
    const shown = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: PLAN }),
    });
    await run(['status', '--project', 'p1', '--conversation', 'c1'], shown.fetchImpl);
    const sent: string[] = [];
    const fetchImpl: FetchImpl = async (url, init = {}) => {
      const { pathname } = new URL(url instanceof Request ? url.url : String(url));
      sent.push(`${init.method ?? 'GET'} ${pathname.replace(/^\/api\/cli\/v1/, '')}`);
      if ((init.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify(conversation({ state: 'replied' })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 'CONFLICT',
            message:
              'That card was already applied at 2026-11-08T10:06:00.000Z, so nothing was decided now.',
            nextAction: '',
            requestId: 'req_1',
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    };
    await expect(
      run(['apply', '--exclude', '2', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 6, message: expect.stringContaining('already applied') });
    expect(sent).toContain('POST /projects/p1/conversations/c1/apply');
  });

  it('refuses when nothing waits to be applied', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () => conversation({ state: 'working', reply: null }),
    });
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 6 });
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });

  const SECRET: Conversation['proposal'] = {
    id: 'card-1',
    kind: 'secret',
    summary: 'the password for qa on staging.example.com',
    secret: { environment: 'staging', field: 'password' },
  };
  const secretCard = (applied: unknown = { applied: SECRET!.summary, ok: true }) =>
    backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: SECRET }),
      'POST /projects/p1/conversations/c1/apply': () => applied,
    });

  const QUESTIONS: Conversation['proposal'] = {
    id: 'card-1',
    kind: 'question',
    summary: '2 questions',
    questions: [
      {
        question: 'What next?',
        header: 'Next',
        options: [
          { label: 'Round 5', description: '' },
          { label: 'Write routes', description: '' },
        ],
        multiSelect: false,
      },
      {
        question: 'Which are bugs?',
        header: 'Bugs',
        options: [
          { label: 'The 204', description: '' },
          { label: 'The 400', description: '' },
        ],
        multiSelect: true,
      },
    ],
  };
  const questionCard = () =>
    backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: QUESTIONS }),
      'POST /projects/p1/conversations/c1/apply': () => ({ applied: '2 questions', ok: true }),
    });

  it("answers a question card with the options' labels, by the questions' text", async () => {
    const { calls, fetchImpl } = questionCard();
    await run(
      ['apply', '--project', 'p1', '--conversation', 'c1', '--answer', '1=b', '--answer', '2=a,b'],
      fetchImpl,
    );
    expect(calls.find(c => c.path.endsWith('/apply'))!.body).toEqual({
      card: 'card-1',
      answers: { 'What next?': 'Write routes', 'Which are bugs?': 'The 204, The 400' },
    });
  });

  it('never decides a question card short of an answer, so the card keeps waiting', async () => {
    const { calls, fetchImpl } = questionCard();
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1', '--answer', '1=b'], fetchImpl),
    ).rejects.toMatchObject({
      exitCode: 5,
      message: expect.stringMatching(/Answer question 2 too/),
    });
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });

  it('asks the server about a question card shown here that was answered elsewhere', async () => {
    const shown = questionCard();
    await run(['status', '--project', 'p1', '--conversation', 'c1'], shown.fetchImpl);
    const sent: string[] = [];
    const fetchImpl: FetchImpl = async (url, init = {}) => {
      const { pathname } = new URL(url instanceof Request ? url.url : String(url));
      sent.push(`${init.method ?? 'GET'} ${pathname.replace(/^\/api\/cli\/v1/, '')}`);
      if ((init.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify(conversation({ state: 'replied' })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 'CONFLICT',
            message:
              'That card was already applied at 2026-11-18T02:16:00.000Z, so nothing was decided now.',
            nextAction: '',
            requestId: 'req_1',
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    };
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1', '--answer', '1=b'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 6, message: expect.stringContaining('already applied') });
    expect(sent).toContain('POST /projects/p1/conversations/c1/apply');
  });

  it('sends the environment named for a run card, and says where the run started', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({
          state: 'proposed',
          proposal: {
            id: 'card-1',
            kind: 'run',
            summary: 'Run 1 test',
            run: { tests: ['k1'], environment: { id: 'e1', name: 'default', isDefault: true } },
          },
        }),
      'POST /projects/p1/conversations/c1/apply': () => ({
        applied: 'Run 1 test',
        ok: true,
        run: { runId: 'e1', tests: ['k1'], environment: 'staging' },
      }),
    });
    await run(
      ['apply', '--project', 'p1', '--conversation', 'c1', '--env', 'staging', '--no-wait'],
      fetchImpl,
    );
    expect(calls.find(c => c.path.endsWith('/apply'))!.body).toEqual({
      card: 'card-1',
      environment: 'staging',
    });
    expect(stderr).toContain('Applied: Run 1 test\n  Run started: 1 test on staging (run e1).');
  });

  it('refuses --env on a card that starts no run, and an empty --env, before anything is sent', async () => {
    const { calls, fetchImpl } = secretCard();
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1', '--env', 'staging'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 5, message: expect.stringMatching(/starts no run/) });
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1', '--env', ' '], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 5, message: expect.stringMatching(/needs the name/) });
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });

  it('refuses --answer on a card that asks no questions', async () => {
    const { calls, fetchImpl } = secretCard();
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1', '--answer', '1=a'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 5, message: expect.stringMatching(/asks no questions/) });
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });

  it('never decides a secret card without its secret, so the card keeps waiting', async () => {
    const { calls, fetchImpl } = secretCard();
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toThrow(/typed by a person.*--secret-stdin/);
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });

  it('asks a person for the secret and sends it in the body only', async () => {
    deps.interactive = true;
    deps.promptSecret = vi.fn(async () => 's3cret');
    const { calls, fetchImpl } = secretCard();
    await run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl);
    expect(deps.promptSecret).toHaveBeenCalledWith(
      'Type the password for qa on staging.example.com: ',
    );
    expect(calls.find(c => c.path.endsWith('/apply'))!.body).toEqual({
      card: 'card-1',
      secrets: { value: 's3cret' },
    });
  });

  it.each([
    ['The password of staging', 'Type the password of staging: '],
    ['API token for staging', 'Type API token for staging: '],
  ])('asks for "%s" mid-sentence', async (summary, question) => {
    deps.interactive = true;
    deps.promptSecret = vi.fn(async () => 's3cret');
    const { fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: { ...SECRET!, summary } }),
      'POST /projects/p1/conversations/c1/apply': () => ({ applied: summary, ok: true }),
    });
    await run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl);
    expect(deps.promptSecret).toHaveBeenCalledWith(question);
  });

  it('reads the secret from what is piped in, with --secret-stdin', async () => {
    deps.readStdin = vi.fn(async () => 's3cret');
    const { calls, fetchImpl } = secretCard();
    await run(['apply', '--project', 'p1', '--conversation', 'c1', '--secret-stdin'], fetchImpl);
    expect(calls.find(c => c.path.endsWith('/apply'))!.body).toMatchObject({
      secrets: { value: 's3cret' },
    });
  });

  it('applies nothing when what was typed is empty', async () => {
    deps.interactive = true;
    deps.promptSecret = vi.fn(async () => '   ');
    const { calls, fetchImpl } = secretCard();
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toThrow(/the card still waits/);
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });

  it('refuses --secret-stdin on a card that asks for no secret', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: PLAN }),
    });
    await expect(
      run(['apply', '--project', 'p1', '--conversation', 'c1', '--secret-stdin'], fetchImpl),
    ).rejects.toThrow(/does not/);
    expect(calls.some(c => c.path.endsWith('/apply'))).toBe(false);
  });
});

describe('testsprite stop', () => {
  it.each([
    [{ ok: true, stopped: true }, 'Stopped.'],
    [{ ok: true }, 'Stopped.'],
    [{ ok: true, stopped: false }, 'Nothing to stop: the agent was not working.'],
  ])('says what stopping %j did', async (answer, said) => {
    const { fetchImpl } = backend({ 'POST /projects/p1/conversations/c1/stop': () => answer });
    await run(['stop', '--project', 'p1', '--conversation', 'c1'], fetchImpl);
    expect(stdout.join('\n')).toContain(said);
  });
});

describe('testsprite reply', () => {
  it('points at reject while a proposal waits', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'proposed', proposal: PLAN }),
    });
    await expect(
      run(['reply', 'more', 'tests', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toThrow(/testsprite reject/);
    expect(calls.some(c => c.path.endsWith('/messages'))).toBe(false);
  });

  it('follows on from where the conversation stood', async () => {
    const reads: string[] = [];
    const { fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () => conversation(),
      'POST /projects/p1/conversations/c1/messages': () => ({ seq: 8 }),
    });
    const spy: ConversationDeps['fetchImpl'] = async (url, init) => {
      reads.push(String(url));
      return fetchImpl(url, init);
    };
    await run(['reply', 'use', 'staging', '--project', 'p1', '--conversation', 'c1'], spy);
    expect(reads.some(u => u.includes('afterSeq=7'))).toBe(true);
  });
});

describe('testsprite status', () => {
  it('reads where the conversation stands without following it', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () => conversation({ reply: 'Two bugs found.' }),
    });
    await run(['status', '--project', 'p1', '--conversation', 'c1'], fetchImpl);
    expect(calls).toHaveLength(1);
    expect(stdout.join('\n')).toContain('Two bugs found.');
  });

  it('exits 1 for a conversation someone stopped, after saying so', async () => {
    const { fetchImpl } = backend({
      'GET /projects/p1/conversations/c1': () =>
        conversation({ state: 'stopped', stopReason: 'stopped_by_user', reply: null }),
    });
    await expect(
      run(['status', '--project', 'p1', '--conversation', 'c1'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(stdout.join('\n')).toContain('it was asked to stop');
  });
});

describe('testsprite discard', () => {
  it("drops the folder's conversation and says what it put back", async () => {
    const { calls, fetchImpl } = backend({
      'POST /projects/p1/conversations/c1/discard': () => ({
        discarded: 'c1',
        released: ['/test-cases/CHK-002.md'],
      }),
    });
    await run(['discard', '--project', 'p1', '--conversation', 'c1'], fetchImpl);
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
      'POST /projects/p1/conversations/c1/discard',
    ]);
    expect(stdout.join('\n')).toContain('Put back 1 unsaved file: /test-cases/CHK-002.md');
  });
});

describe('testsprite status --list', () => {
  const summary = (id: string) => ({
    id,
    title: `talk ${id}`,
    state: 'replied',
    lastMessageAt: '2026-01-01T00:00:00.000Z',
    portalUrl: `https://portal/${id}`,
  });
  /** Three conversations, served `limit` at a time; the token is the next index. */
  const paged = () =>
    backend({
      'GET /projects/p1/conversations': (_body, query) => {
        const all = ['c3', 'c2', 'c1'];
        const from = Number(query.cursor ?? 0);
        const to = from + Number(query.limit);
        return {
          conversations: all.slice(from, to).map(summary),
          nextToken: to < all.length ? String(to) : null,
        };
      },
    });
  const listCalls = (calls: Call[]) => calls.map(c => c.query);

  it('lists every conversation, reading on until the server has no more', async () => {
    const pages = [
      { conversations: [summary('c3')], nextToken: 'after-c3' },
      { conversations: [summary('c2')], nextToken: 'after-c2' },
      { conversations: [summary('c1')], nextToken: null },
    ];
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations': () => pages[calls.length - 1],
    });
    await run(['status', '--list', '--project', 'p1'], fetchImpl);
    expect(listCalls(calls).map(q => q.cursor)).toEqual([undefined, 'after-c3', 'after-c2']);
    expect(
      stdout
        .join('\n')
        .split('\n')
        .map(line => line.slice(0, 2)),
    ).toEqual(['c3', 'c2', 'c1']);
    expect(stdout.join('\n')).not.toContain('nextToken');
  });

  it('with --page-size alone, prints one page and the token of the next', async () => {
    const { calls, fetchImpl } = paged();
    await run(['status', '--list', '--project', 'p1', '--page-size', '2'], fetchImpl);
    expect(listCalls(calls)).toEqual([{ limit: '2' }]);
    expect(stdout.join('\n')).toMatch(/^c3 .*\nc2 .*\n\nnextToken: 2$/);
  });

  it('resumes from --starting-token and stops at --max-items', async () => {
    const { calls, fetchImpl } = paged();
    await run(
      ['--output', 'json', 'status', '--list', '--project', 'p1', '--starting-token', '1'],
      fetchImpl,
    );
    expect(JSON.parse(stdout.join('\n'))).toMatchObject({
      conversations: [{ id: 'c2' }, { id: 'c1' }],
      nextToken: null,
    });
    stdout.length = 0;
    await run(
      ['--output', 'json', 'status', '--list', '--project', 'p1', '--max-items', '1'],
      fetchImpl,
    );
    expect(calls.at(-1)!.query).toEqual({ limit: '1' });
    expect(JSON.parse(stdout.join('\n'))).toMatchObject({
      conversations: [{ id: 'c3' }],
      nextToken: '1',
    });
  });

  it('prints the one page a backend from before paging answers with', async () => {
    const { calls, fetchImpl } = backend({
      'GET /projects/p1/conversations': () => ({ conversations: [summary('c1')] }),
    });
    await run(['--output', 'json', 'status', '--list', '--project', 'p1'], fetchImpl);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(stdout.join('\n'))).toEqual({
      conversations: [summary('c1')],
      nextToken: null,
    });
  });

  it('refuses to resume on a backend from before paging, which would answer with page one', async () => {
    const { fetchImpl } = backend({
      'GET /projects/p1/conversations': () => ({ conversations: [summary('c3')] }),
    });
    await expect(
      run(['status', '--list', '--project', 'p1', '--starting-token', '1'], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 7, code: 'UNSUPPORTED' });
    expect(stdout).toEqual([]);
  });

  it('says a resumed list has run out, not that the project has no conversations', async () => {
    const { fetchImpl } = paged();
    await run(['status', '--list', '--project', 'p1', '--starting-token', '3'], fetchImpl);
    expect(stdout.join('\n')).toBe('No more conversations.');
  });

  it('refuses a paging flag without --list before it looks for a key', async () => {
    const { fetchImpl } = paged();
    deps = { ...deps, credentialsPath: join(tmpdir(), 'no-such-credentials') };
    await expect(run(['status', '--max-items', '2'], fetchImpl)).rejects.toMatchObject({
      exitCode: 5,
    });
  });

  it.each([
    [['--page-size', '2'], 'page-size'],
    [['--starting-token', 't'], 'starting-token'],
    [['--max-items', '2'], 'max-items'],
  ])('refuses %j on a status that lists nothing', async (flags, flag) => {
    const { calls, fetchImpl } = paged();
    await expect(
      run(['status', '--project', 'p1', '--conversation', 'c1', ...flags], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 5, nextAction: expect.stringContaining(`--${flag}`) });
    expect(calls).toHaveLength(0);
  });

  it.each(['', '  '])(
    'refuses an empty --starting-token %j, which would list page one',
    async t => {
      const { calls, fetchImpl } = paged();
      await expect(
        run(['status', '--list', '--project', 'p1', '--starting-token', t], fetchImpl),
      ).rejects.toMatchObject({
        exitCode: 5,
        nextAction: expect.stringContaining('--starting-token'),
      });
      expect(calls).toHaveLength(0);
    },
  );

  it('reads a number as `project list` does', async () => {
    const { calls, fetchImpl } = paged();
    await run(['status', '--list', '--project', 'p1', '--page-size', '2.0'], fetchImpl);
    expect(listCalls(calls)).toEqual([{ limit: '2' }]);
  });

  it.each(['0', '101', '2.5', 'many'])('refuses --page-size %s', async size => {
    const { calls, fetchImpl } = paged();
    await expect(
      run(['status', '--list', '--project', 'p1', '--page-size', size], fetchImpl),
    ).rejects.toMatchObject({ exitCode: 5 });
    expect(calls).toHaveLength(0);
  });
});
