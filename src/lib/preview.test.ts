import { describe, expect, it } from 'vitest';
import { ApiError } from './errors.js';
import {
  previewRequest,
  renderEnvironmentDeleteImpact,
  renderProjectDeleteImpact,
  renderRunPreview,
  renderTestListDeleteImpact,
} from './preview.js';

async function errorOf(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    return err as ApiError;
  }
  throw new Error('expected a rejection');
}

describe('previewRequest', () => {
  it('returns what the server answered', async () => {
    await expect(previewRequest('run', async () => ({ total: 1 }))).resolves.toEqual({ total: 1 });
  });

  it('a server without the route: UNSUPPORTED, saying nothing was changed', async () => {
    const routeMissing = ApiError.fromEnvelope(
      {
        message: 'Cannot GET /api/cli/v1/projects/p1/delete-impact',
        error: 'Not Found',
        statusCode: 404,
      },
      404,
    );
    const err = await errorOf(
      previewRequest('project delete', async () => {
        throw routeMissing;
      }),
    );
    expect(err.code).toBe('UNSUPPORTED');
    expect(err.exitCode).toBe(7);
    expect(err.message).toBe('This server cannot preview `testsprite project delete` yet.');
    expect(err.nextAction).toContain('Nothing was changed');
    expect(err.details).toEqual({ reason: 'dry-run-unsupported' });
  });

  it('a project that does not exist stays the NOT_FOUND the real command gets', async () => {
    const notFound = ApiError.fromEnvelope(
      {
        error: {
          code: 'NOT_FOUND',
          message: 'Project not found.',
          nextAction: 'List projects.',
          requestId: 'req_1',
          details: { resource: 'project', id: 'p1' },
        },
      },
      404,
    );
    const err = await errorOf(
      previewRequest('project delete', async () => {
        throw notFound;
      }),
    );
    expect(err).toBe(notFound);
    expect(err.exitCode).toBe(4);
  });
});

describe('renderRunPreview', () => {
  it('lists what would start, what would not, and the cost', () => {
    const text = renderRunPreview({
      dryRun: true,
      projects: [
        {
          projectId: 'p1',
          total: 3,
          tests: [
            { testId: 'LOGIN-001', title: 'Logs in', requested: false },
            { testId: 'PAY-001', title: 'Pays', requested: true },
            {
              testId: 'REFUND-001',
              title: 'Refunds',
              requested: true,
              blocked: { reason: 'no_producer', message: 'nothing produces receipt' },
            },
          ],
          held: [{ testId: 'CART-001', runId: 'run_9', resultId: 'res_9' }],
          environment: { id: 'env_1', name: 'staging' },
          createsEnvironment: false,
          targetUrl: 'https://staging.example.com',
          credits: 1,
          tunnel: false,
        },
      ],
      credits: 1,
    });
    expect(text).toBe(
      [
        '[dry-run] Nothing was started or charged.',
        '',
        'Project p1',
        '  environment: staging',
        '  target URL:  https://staging.example.com',
        '  tunnel:      none',
        '  would start 2 tests:',
        '    LOGIN-001  Logs in  (dependency)',
        '    PAY-001  Pays',
        '  blocked, would not run (1):',
        '    REFUND-001  Refunds: nothing produces receipt',
        '  held by another run, would not start (1):',
        '    CART-001  run run_9',
        '  estimated cost: 1 credit',
      ].join('\n'),
    );
  });

  it('says when the run would create its environment, open a tunnel, or skip a project', () => {
    const base = { total: 0, tests: [], held: [], credits: 0 };
    const text = renderRunPreview({
      dryRun: true,
      projects: [
        {
          ...base,
          projectId: 'p1',
          environment: { name: 'github-pr-7' },
          createsEnvironment: true,
          targetUrl: 'https://pr-7.example.com',
          tunnel: false,
        },
        {
          ...base,
          projectId: 'p2',
          environment: null,
          createsEnvironment: true,
          targetUrl: null,
          tunnel: true,
        },
        {
          projectId: 'p3',
          testIds: ['T-1'],
          refused: { reason: 'billing_hold', message: 'paused' },
        },
      ],
      notFound: ['T-9'],
      credits: 0,
    });
    expect(text).toContain('  environment: github-pr-7 (would be created)');
    expect(text).toContain('  environment: a temporary environment (would be created)');
    expect(text).toContain('  tunnel:      would open');
    expect(text).toContain('  would not run (billing_hold): paused');
    expect(text).toContain('Not in the test list: T-9');
    expect(text).toContain('Estimated cost in total: 0 credits');
  });

  it('keeps a server title on its own line', () => {
    const text = renderRunPreview({
      dryRun: true,
      projects: [
        {
          projectId: 'p1',
          total: 1,
          tests: [{ testId: 'T-1', title: 'one\nProject forged', requested: true }],
          held: [],
          environment: { id: 'e', name: 'default' },
          createsEnvironment: false,
          targetUrl: null,
          credits: 0.5,
          tunnel: false,
        },
      ],
      credits: 0.5,
    });
    expect(text.split('\n').filter(line => line.startsWith('Project'))).toEqual(['Project p1']);
    expect(text).toContain('estimated cost: 0.5 credits');
  });
});

describe('delete impact', () => {
  it('a project: what goes with it, and the test lists that only lose tests', () => {
    expect(
      renderProjectDeleteImpact({
        projectId: 'p1',
        name: 'Shop',
        tests: 12,
        environments: ['production', 'staging'],
        schedules: [{ id: 's1', name: 'Nightly' }],
        testLists: [{ id: 'l1', name: 'Smoke', tests: 4 }],
        runsInFlight: ['run_1'],
      }),
    ).toBe(
      [
        '[dry-run] Nothing was deleted.',
        'Deleting project Shop (p1) would delete:',
        '  12 tests and their results',
        '  2 environments: production, staging',
        '  1 schedule:',
        '    Nightly (s1)',
        '1 test list would lose tests (the lists stay):',
        '    Smoke (l1): 4 tests',
        '1 run still in flight would be deleted with it:',
        '    run_1',
      ].join('\n'),
    );
  });

  it('a test list: its schedules', () => {
    expect(renderTestListDeleteImpact({ listId: 'l1', name: 'Smoke', schedules: [] })).toBe(
      [
        '[dry-run] Nothing was deleted.',
        'Deleting test list Smoke (l1) would delete:',
        '  0 schedules',
        'Its tests stay in their projects.',
      ].join('\n'),
    );
  });

  it('an environment: what points at it, and that a default is refused', () => {
    const text = renderEnvironmentDeleteImpact({
      name: 'staging',
      isDefault: true,
      schedules: [{ id: 's1', name: 'Nightly' }],
      testLists: [{ id: 'l1', name: 'Smoke' }],
    });
    expect(text).toContain('is the project default, so the delete would be refused');
    expect(text).toContain('  1 schedule pinned to it:\n    Nightly (s1)');
    expect(text).toContain('  1 test list mapped to it:\n    Smoke (l1)');
  });
});
