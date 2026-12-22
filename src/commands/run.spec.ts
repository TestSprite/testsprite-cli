import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { projectHarness, projectRun, runListing } from '../../test/helpers/project-run.js';
import { resultLine } from '../../test/helpers/result-list.js';
import { createRunCommand, type TestDeps } from './test.js';

function root(deps: TestDeps) {
  const program = new Command('testsprite')
    .enablePositionalOptions()
    .option('--output <mode>', '', 'json');
  program.addCommand(createRunCommand(deps));
  function exits(command: Command) {
    command.exitOverride();
    command.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    command.commands.forEach(exits);
  }
  exits(program);
  return { command: program, run: (args: string[]) => program.parseAsync(args, { from: 'user' }) };
}

describe('single root run selection', () => {
  it.each([['--project', 'project_1'], []])(
    'launches an unfiltered project with %j',
    async (...args) => {
      const h = projectHarness();
      await root({ ...h.deps, env: { ...h.deps.env, TESTSPRITE_PROJECT_ID: 'project_1' } }).run([
        'run',
        ...args,
        '--no-wait',
      ]);
      const posts = h.calls.filter(call => call.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url.pathname).toBe('/api/cli/v1/projects/project_1/runs');
      expect(posts[0]!.body).toEqual({});
      expect(h.calls.some(call => call.url.pathname === '/api/cli/v1/tests')).toBe(false);
    },
  );

  it('groups deduplicated named IDs by their actual project, ignoring project context', async () => {
    const h = projectHarness({
      answer: (url, init) => {
        const match = url.pathname.match(/\/tests\/(a|b|c)$/);
        if (match)
          return json({
            id: match[1],
            type: 'frontend',
            projectId: match[1] === 'b' ? 'p2' : 'p1',
          });
        if (url.pathname.endsWith('/env')) return json({ environments: [] });
        const post = url.pathname.match(/\/projects\/(p1|p2)\/runs$/);
        if (post && init.method === 'POST')
          return json(projectRun({ projectId: post[1], runId: `run-${post[1]}` }));
      },
    });
    await root({ ...h.deps, env: { ...h.deps.env, TESTSPRITE_PROJECT_ID: 'ignored' } }).run([
      'run',
      'a',
      'b',
      'a',
      'c',
      '--no-wait',
    ]);
    expect(
      h.calls.filter(call => call.method === 'POST').map(call => [call.url.pathname, call.body]),
    ).toEqual([
      ['/api/cli/v1/projects/p1/runs', { testIds: ['a', 'c'] }],
      ['/api/cli/v1/projects/p2/runs', { testIds: ['b'] }],
    ]);
    expect(h.calls.some(call => call.url.pathname.includes('ignored'))).toBe(false);
  });

  it.each([
    [['--project', 'project_1'], {}],
    [['test_xyz'], { testIds: ['test_xyz'] }],
  ])(
    "sends no concurrency limit, so the project's setting applies: %j",
    async (selection, body) => {
      const h = projectHarness();
      await root(h.deps).run(['run', ...selection, '--no-wait']);
      expect(h.calls.find(call => call.method === 'POST')!.body).toEqual(body);
    },
  );

  it.each([['--project', 'project_1'], ['test_xyz'], ['--testlist', 'list-1']])(
    '--max-concurrency is an unknown option: %j',
    async (...selection) => {
      const h = projectHarness();
      await expect(
        root(h.deps).run(['run', ...selection, '--max-concurrency', '7']),
      ).rejects.toMatchObject({ code: 'commander.unknownOption' });
      expect(h.calls).toEqual([]);
    },
  );

  it('sends nothing about healing: the server decides per run', async () => {
    const h = projectHarness();
    await root(h.deps).run(['run', 'test_xyz', '--no-wait']);
    expect(h.calls.find(call => call.method === 'POST')!.body).toEqual({
      testIds: ['test_xyz'],
    });
    await expect(
      root(h.deps).run(['run', 'test_xyz', '--no-wait', '--no-auto-heal']),
    ).rejects.toMatchObject({ code: 'commander.unknownOption' });
  });

  it.each([
    ['a', '--project', 'project_1'],
    ['--project', ''],
    ['--project', '   '],
    ['--testlist', ''],
    ['--testlist', '   '],
    ['--project', 'project_1', '--testlist', 'list-1'],
    ['a', '--filter', 'name'],
    ...['--env', '--tunnel-client', '--filter'].map(flag => [
      '--testlist',
      'list-1',
      flag,
      'value',
    ]),
    ['--testlist', 'list-1', '--skip-dependencies'],
  ])('rejects selectors or list flags before business work: %j', async (...args) => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'NOT_FOUND',
              message: 'Selector validation must prevent this request.',
              nextAction: 'Reject conflicting selectors locally.',
              requestId: 'req-selector-validation',
              details: {},
            },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        ),
    );
    const createTunnelClient = vi.fn();
    const error = await root({
      fetchImpl,
      createTunnelClient,
      env: {
        TESTSPRITE_API_KEY: 'sk-user-test',
        TESTSPRITE_API_URL: 'https://api.example.com',
        TESTSPRITE_PROJECT_ID: 'fallback',
      },
    })
      .run(['run', ...args])
      .catch((caught: unknown) => caught);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(createTunnelClient).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 5 });
  });

  it('requires a project context without named tests or a list', async () => {
    await expect(root({ env: {} }).run(['run'])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      exitCode: 5,
    });
  });
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** What the server answers a run preview with. */
function projectPreview(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'project_1',
    total: 2,
    integrationTests: 0,
    tests: [
      { testId: 'LOGIN-001', title: 'Logs in', requested: false },
      { testId: 'test_xyz', title: 'Pays', requested: true },
    ],
    held: [],
    environment: { id: 'env_default', name: 'default' },
    createsEnvironment: false,
    targetUrl: 'https://example.com',
    credits: 1,
    ...overrides,
  };
}

describe('run --dry-run', () => {
  const previewPath = '/api/cli/v1/projects/project_1/runs/dry-run';
  function previewHarness(
    answer?: (url: URL, init: RequestInit) => Response | undefined,
    preview = projectPreview(),
  ) {
    return projectHarness({
      answer: (url, init) =>
        answer?.(url, init) ??
        (url.pathname === previewPath && init.method === 'POST' ? json(preview) : undefined),
    });
  }
  /** A preview may read anything, and writes only its own question. */
  const writes = (h: ReturnType<typeof projectHarness>) =>
    h.calls.filter(call => call.method !== 'GET').map(call => call.url.pathname);

  it('asks the server what a named test would start and prints it, starting nothing', async () => {
    const h = previewHarness();
    const createTunnelClient = vi.fn();
    await root({ ...h.deps, createTunnelClient }).run(['run', 'test_xyz', '--dry-run']);

    expect(writes(h)).toEqual([previewPath]);
    const post = h.calls.find(call => call.method === 'POST')!;
    expect(post.body).toEqual({ testIds: ['test_xyz'] });
    expect(post.headers.has('idempotency-key')).toBe(false);
    expect(createTunnelClient).not.toHaveBeenCalled();
    expect(JSON.parse(h.stdout.join(''))).toEqual({
      dryRun: true,
      projects: [{ ...projectPreview(), tunnel: false }],
      credits: 1,
    });
  });

  it('text: the tests, the dependency the server adds, the environment and the cost', async () => {
    const h = previewHarness();
    await root(h.deps).run(['--output', 'text', 'run', 'test_xyz', '--dry-run']);

    expect(h.stdout.join('\n')).toBe(
      [
        '[dry-run] Nothing was started or charged.',
        '',
        'Project project_1',
        '  environment: default',
        '  target URL:  https://example.com',
        '  tunnel:      none',
        '  would start 2 tests:',
        '    LOGIN-001  Logs in  (dependency)',
        '    test_xyz  Pays',
        '  estimated cost: 1 credit',
      ].join('\n'),
    );
  });

  it('every requested test held: a waiting run names the run it would join, another is refused', async () => {
    const conflict = () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'CONFLICT',
            message: 'Test case test_xyz already has run run_9 in flight.',
            nextAction: 'Wait for it.',
            requestId: 'req_1',
            details: {
              reason: 'run_in_flight',
              conflicts: [{ testId: 'test_xyz', currentRunId: 'run_9', currentResultId: 'res_9' }],
            },
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    const answer = (url: URL, init: RequestInit) =>
      url.pathname === previewPath && init.method === 'POST' ? conflict() : undefined;

    const waiting = previewHarness(answer);
    await root(waiting.deps).run(['--output', 'text', 'run', 'test_xyz', '--wait', '--dry-run']);
    expect(waiting.stdout.join('\n')).toContain('    test_xyz  run run_9');
    expect(writes(waiting)).toEqual([previewPath]);

    const detached = previewHarness(answer);
    await expect(root(detached.deps).run(['run', 'test_xyz', '--dry-run'])).rejects.toMatchObject({
      exitCode: 6,
    });
    expect(writes(detached)).toEqual([previewPath]);
  });

  it('a whole project sends no test ids; --env and --skip-dependencies ride along', async () => {
    const h = previewHarness();
    await root(h.deps).run([
      'run',
      '--project',
      'project_1',
      '--env',
      'default',
      '--skip-dependencies',
      '--dry-run',
    ]);

    expect(h.calls.find(call => call.method === 'POST')!.body).toEqual({
      environment: 'default',
      skipDependencies: true,
    });
  });

  it('--filter is resolved to the matching tests before the server is asked', async () => {
    const h = previewHarness((url, init) =>
      url.pathname === '/api/cli/v1/tests' && (init.method ?? 'GET') === 'GET'
        ? json({
            items: [
              { id: 'a', title: 'checkout pays', type: 'frontend', projectId: 'project_1' },
              { id: 'b', title: 'login', type: 'frontend', projectId: 'project_1' },
            ],
            nextToken: null,
          })
        : undefined,
    );
    await root(h.deps).run(['run', '--project', 'project_1', '--filter', 'checkout', '--dry-run']);

    expect(h.calls.find(call => call.method === 'POST')!.body).toEqual({ testIds: ['a'] });
  });

  it('a filter that matches nothing previews nothing, writes no report and exits as the run would', async () => {
    const h = previewHarness((url, init) =>
      url.pathname === '/api/cli/v1/tests' && (init.method ?? 'GET') === 'GET'
        ? json({ items: [], nextToken: null })
        : undefined,
    );
    await expect(
      root(h.deps).run(['run', '--project', 'project_1', '--filter', 'nope', '--dry-run']),
    ).rejects.toMatchObject({ exitCode: 5 });

    expect(writes(h)).toEqual([]);
    expect(JSON.parse(h.stdout.join(''))).toEqual({ dryRun: true, projects: [], credits: 0 });

    const allowed = previewHarness((url, init) =>
      url.pathname === '/api/cli/v1/tests' && (init.method ?? 'GET') === 'GET'
        ? json({ items: [], nextToken: null })
        : undefined,
    );
    await root(allowed.deps).run([
      'run',
      '--project',
      'project_1',
      '--filter',
      'nope',
      '--dry-run',
      '--allow-empty',
    ]);
    expect(writes(allowed)).toEqual([]);
  });

  it('a local environment: says a tunnel would open, and opens none', async () => {
    const createTunnelClient = vi.fn();
    const h = previewHarness(
      url =>
        url.pathname.endsWith('/projects/project_1/env')
          ? json({
              environments: [
                { id: 'env_local', name: 'local', url: 'http://localhost:5173', isDefault: true },
              ],
            })
          : undefined,
      projectPreview({
        environment: { id: 'env_local', name: 'local' },
        targetUrl: 'http://localhost:5173',
      }),
    );
    await root({ ...h.deps, createTunnelClient }).run([
      '--output',
      'text',
      'run',
      'test_xyz',
      '--dry-run',
    ]);

    expect(writes(h)).toEqual([previewPath]);
    expect(h.calls.find(call => call.method === 'POST')!.body).toEqual({
      testIds: ['test_xyz'],
      targetUrl: 'http://localhost:5173',
      tunnel: true,
    });
    expect(createTunnelClient).not.toHaveBeenCalled();
    expect(h.stdout.join('\n')).toContain('  tunnel:      would open');
    expect(h.stderr.join('\n')).not.toContain('opening a tunnel');
  });

  it('blocked and held tests are listed with why they would not run', async () => {
    const h = previewHarness(
      undefined,
      projectPreview({
        tests: [
          {
            testId: 'test_xyz',
            title: 'Refunds',
            requested: true,
            blocked: { reason: 'no_producer', message: 'nothing produces receipt' },
          },
        ],
        held: [{ testId: 'CART-001', runId: 'run_9', resultId: 'res_9' }],
        credits: 0,
      }),
    );
    await root(h.deps).run(['--output', 'text', 'run', 'test_xyz', '--dry-run']);

    const text = h.stdout.join('\n');
    expect(text).toContain('  would start 0 tests');
    expect(text).toContain('    test_xyz  Refunds: nothing produces receipt');
    expect(text).toContain('    CART-001  run run_9');
  });

  it('a refusal is the error the run would get, with its exit code', async () => {
    const h = previewHarness((url, init) =>
      url.pathname === previewPath && init.method === 'POST'
        ? json(
            {
              error: {
                code: 'INSUFFICIENT_CREDITS',
                message: 'Not enough credits.',
                nextAction: 'Top up.',
                requestId: 'req_1',
                details: {},
              },
            },
            402,
          )
        : undefined,
    );
    await expect(root(h.deps).run(['run', 'test_xyz', '--dry-run'])).rejects.toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      exitCode: 12,
    });
    expect(h.stdout).toEqual([]);
  });

  it('a server without the preview: UNSUPPORTED, and the run is not sent in its place', async () => {
    const h = previewHarness((url, init) =>
      url.pathname === previewPath && init.method === 'POST'
        ? json({ message: `Cannot POST ${previewPath}`, error: 'Not Found', statusCode: 404 }, 404)
        : undefined,
    );
    await expect(root(h.deps).run(['run', 'test_xyz', '--dry-run'])).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      exitCode: 7,
      message: 'This server cannot preview `testsprite run` yet.',
    });
    expect(writes(h)).toEqual([previewPath]);
  });

  it('needs credentials like the run it previews', async () => {
    const h = previewHarness();
    await expect(
      root({ ...h.deps, env: {}, credentialsPath: '/nonexistent/credentials' }).run([
        'run',
        'test_xyz',
        '--dry-run',
      ]),
    ).rejects.toMatchObject({ exitCode: 3 });
    expect(h.calls).toEqual([]);
  });

  it('local validation still refuses before any request', async () => {
    const h = previewHarness();
    const ids = Array.from({ length: 5001 }, (_, i) => `t${i}`);
    await expect(
      root(h.deps).run(['run', '--dry-run', '--timeout', '0', ...ids.slice(0, 2)]),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 5 });
    expect(h.calls).toEqual([]);
  });

  it('is a launch option: refused before `run wait`, unknown after it', async () => {
    const h = previewHarness();
    await expect(root(h.deps).run(['run', '--dry-run', 'wait', 'r1'])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(root(h.deps).run(['run', 'wait', 'r1', '--dry-run'])).rejects.toMatchObject({
      code: 'commander.unknownOption',
    });
    expect(h.calls).toEqual([]);
  });

  it('a test list: the list is read, the server is asked once, nothing is started', async () => {
    const listPreview = {
      listId: 'list-1',
      projects: [
        projectPreview(),
        { projectId: 'p2', testIds: ['b'], refused: { reason: 'billing_hold', message: 'paused' } },
      ],
      notFound: ['zzz'],
      credits: 1,
    };
    const h = projectHarness({
      answer: (url, init) => {
        if (url.pathname.endsWith('/testlist/list-1'))
          return json({
            id: 'list-1',
            cases: [{ testId: 'test_xyz', type: 'frontend', projectId: 'project_1' }],
            projectEnvironments: [],
          });
        if (url.pathname.endsWith('/testlist/list-1/run/dry-run') && init.method === 'POST')
          return json(listPreview);
      },
    });
    // An id that is not in the list is exit 4, as on the run; the preview is still printed.
    await expect(
      root(h.deps).run(['run', 'test_xyz', 'zzz', '--testlist', 'list-1', '--dry-run']),
    ).rejects.toMatchObject({ exitCode: 4 });

    expect(writes(h)).toEqual(['/api/cli/v1/testlist/list-1/run/dry-run']);
    const post = h.calls.find(call => call.method === 'POST')!;
    expect(post.body).toEqual({ testIds: ['test_xyz', 'zzz'] });
    expect(post.headers.has('idempotency-key')).toBe(false);
    expect(JSON.parse(h.stdout.join(''))).toEqual({
      dryRun: true,
      projects: [{ ...projectPreview(), tunnel: false }, listPreview.projects[1]],
      notFound: ['zzz'],
      credits: 1,
    });
  });

  it('a test list on a local environment asks with tunnel: true and names the frontend tests', async () => {
    const createTunnelClient = vi.fn();
    const h = projectHarness({
      answer: (url, init) => {
        if (url.pathname.endsWith('/testlist/list-1'))
          return json({
            id: 'list-1',
            cases: [{ testId: 'test_xyz', type: 'frontend', projectId: 'project_1' }],
            projectEnvironments: [],
          });
        if (url.pathname.endsWith('/projects/project_1/env'))
          return json({
            environments: [
              { id: 'env_local', name: 'local', url: 'http://localhost:5173', isDefault: true },
            ],
          });
        if (url.pathname.endsWith('/testlist/list-1/run/dry-run') && init.method === 'POST')
          return json({ listId: 'list-1', projects: [projectPreview()], credits: 1 });
      },
    });
    await root({ ...h.deps, createTunnelClient }).run(['run', '--testlist', 'list-1', '--dry-run']);

    expect(h.calls.find(call => call.method === 'POST')!.body).toEqual({
      testIds: ['test_xyz'],
      tunnel: true,
    });
    expect(createTunnelClient).not.toHaveBeenCalled();
    expect(JSON.parse(h.stdout.join('')).projects[0]).toMatchObject({ tunnel: true });
  });

  it('a test list on a local environment previews the tunnel only when the run would open one', async () => {
    const h = projectHarness({
      answer: (url, init) => {
        if (url.pathname.endsWith('/testlist/list-1'))
          return json({
            id: 'list-1',
            cases: [{ testId: 'test_xyz', type: 'frontend', projectId: 'project_1' }],
            projectEnvironments: [],
          });
        if (url.pathname.endsWith('/projects/project_1/env'))
          return json({
            environments: [
              { id: 'env_local', name: 'local', url: 'http://localhost:5173', isDefault: true },
            ],
          });
        if (url.pathname.endsWith('/testlist/list-1/run/dry-run') && init.method === 'POST')
          return json({ listId: 'list-1', projects: [projectPreview()], credits: 1 });
      },
    });
    await root(h.deps).run(['run', '--testlist', 'list-1', '--dry-run']);
    h.calls.length = 0;

    await root(h.deps).run(['run', '--testlist', 'list-1', '--dry-run', '--no-wait']);
    expect(h.calls.find(call => call.method === 'POST')!.body).toEqual({});
  });

  it('a test list whose every project would be refused previews as exit 6', async () => {
    const h = projectHarness({
      answer: (url, init) => {
        if (url.pathname.endsWith('/testlist/list-1')) return json({ id: 'list-1', cases: [] });
        if (url.pathname.endsWith('/testlist/list-1/run/dry-run') && init.method === 'POST')
          return json({
            listId: 'list-1',
            projects: [{ projectId: 'p2', testIds: ['b'], refused: { reason: 'local_address' } }],
            credits: 0,
          });
      },
    });
    await expect(
      root(h.deps).run(['run', '--testlist', 'list-1', '--dry-run']),
    ).rejects.toMatchObject({ exitCode: 6 });
  });

  it('an empty test list previews as exit 5, or 0 with --allow-empty', async () => {
    const h = projectHarness({
      answer: (url, init) => {
        if (url.pathname.endsWith('/testlist/list-1')) return json({ id: 'list-1', cases: [] });
        if (url.pathname.endsWith('/testlist/list-1/run/dry-run') && init.method === 'POST')
          return json({ listId: 'list-1', projects: [], credits: 0 });
      },
    });
    await expect(
      root(h.deps).run(['run', '--testlist', 'list-1', '--dry-run']),
    ).rejects.toMatchObject({ exitCode: 5 });
    await root(h.deps).run(['run', '--testlist', 'list-1', '--dry-run', '--allow-empty']);
  });
});

describe('root list and lifecycle adapters', () => {
  function listHarness(receipt: unknown = { accepted: [], conflicts: [], deferred: [] }) {
    return projectHarness({
      answer: (url, init) => {
        if (url.pathname.endsWith('/testlist/list-1')) return json({ id: 'list-1', cases: [] });
        if (url.pathname.endsWith('/testlist/list-1/run') && init.method === 'POST')
          return json(receipt);
      },
    });
  }

  it.each([[], ['a', 'b', 'a']])(
    'launches whole list or ordered deduplicated subset %j',
    async (...ids) => {
      const h = listHarness();
      await root({ ...h.deps, env: { ...h.deps.env, TESTSPRITE_PROJECT_ID: 'ignored' } }).run([
        'run',
        ...ids,
        '--testlist',
        'list-1',
        '--no-wait',
        // The harness's list starts nothing; without this the launch is exit 5.
        '--allow-empty',
      ]);
      const posts = h.calls.filter(call => call.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url.pathname).toBe('/api/cli/v1/testlist/list-1/run');
      expect(posts[0]!.body).toEqual({
        ...(ids.length ? { testIds: ['a', 'b'] } : {}),
      });
      expect(JSON.parse(h.stdout.join(''))).toMatchObject({
        runs: [],
        results: [],
        conflicts: [],
        deferred: [],
      });
    },
  );

  it('a list run sends no concurrency limit', async () => {
    const h = listHarness();
    await root(h.deps).run(['run', '--testlist', 'list-1', '--no-wait', '--allow-empty']);
    expect(h.calls.find(call => call.method === 'POST')!.body).toEqual({});
  });

  it('waits independently for deduplicated run IDs without dispatching', async () => {
    const h = projectHarness({
      answer: url => {
        if (url.pathname.endsWith('/results')) {
          const id = url.searchParams.get('run')!;
          return json(
            runListing({ runId: id, status: 'finished', cancelled: false }, [
              resultLine({ resultId: `r-${id}`, runId: id, testStatus: 'PASSED' }),
            ]),
          );
        }
      },
    });
    await root(h.deps).run(['run', 'wait', 'r1', 'r2', 'r1', '--timeout', '17']);
    expect(h.calls.map(call => call.url.searchParams.get('run'))).toEqual(['r1', 'r2']);
    expect(h.calls.every(call => call.method === 'GET')).toBe(true);
    expect(JSON.parse(h.stdout.join('')).summary).toMatchObject({ total: 2, passed: 2 });
  });

  it('cancels once per unique run without enumerating members', async () => {
    const h = projectHarness({
      answer: url => {
        if (url.pathname.includes('/cancel'))
          return json({
            runId: url.pathname.split('/').at(-2),
            alreadyFinished: false,
            alreadyCancelled: false,
            results: [],
          });
      },
    });
    await root(h.deps).run(['run', 'cancel', 'r1', 'r2', 'r1']);
    expect(h.calls.map(call => [call.method, call.url.pathname])).toEqual([
      ['POST', '/api/cli/v1/runs/r1/cancel'],
      ['POST', '/api/cli/v1/runs/r2/cancel'],
    ]);
  });

  it.each([
    ['--project', 'p', 'wait', 'r'],
    ['--timeout', '17', 'wait', 'r'],
    ['--no-wait', 'cancel', 'r'],
    ['--testlist', 'l', 'cancel', 'r'],
  ])('rejects parent launch options before lifecycle child: %j', async (...args) => {
    const fetchImpl = vi.fn();
    await expect(root({ fetchImpl }).run(['run', ...args])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['wait', 'cancel'])('rejects dispatch concurrency on %s', async child => {
    await expect(root({}).run(['run', child, 'r', '--max-concurrency', '4'])).rejects.toMatchObject(
      { code: 'commander.unknownOption' },
    );
  });
});
