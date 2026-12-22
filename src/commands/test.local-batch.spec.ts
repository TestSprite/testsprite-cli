import { afterEach, describe, expect, it, vi } from 'vitest';
import { runListing } from '../../test/helpers/project-run.js';
import { resultLine } from '../../test/helpers/result-list.js';
import { ShutdownController } from '../lib/interrupt.js';
import { InterruptError } from '../lib/errors.js';
import { takeTelemetryExtras } from '../lib/telemetry.js';

import { fixture, cases, json } from '../../test/helpers/local-project.js';
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('native project launches on a local environment', () => {
  it('sends 60 named tests in one project request, owns one run, and closes one tunnel', async () => {
    const tests = cases(60);
    const h = fixture(tests);
    await h.run([...tests.map(test => test.id)]);
    expect(h.launches()).toHaveLength(1);
    expect(h.launches()[0]!.body).toMatchObject({
      testIds: tests.map(test => test.id),
      tunnelClientId: 'client-local',
    });
    expect(h.launches()[0]!.body).not.toHaveProperty('maxConcurrency');
    expect(h.output()).toMatchObject({
      runs: [{ runId: 'exec-P' }],
      summary: { total: 60, passed: 60 },
    });
    expect(h.stops()).toBe(1);
    expect(h.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });
  it('sends one request per project, with no idempotency key, and never a limit through a tunnel', async () => {
    const h = fixture([
      { id: 'a', projectId: 'P', type: 'frontend' },
      { id: 'b', projectId: 'Q', type: 'frontend' },
    ]);
    await h.run(['a', 'b']);
    const launches = h.launches();
    expect(launches.map(call => call.url.pathname.split('/').at(-2))).toEqual(['P', 'Q']);
    expect(launches.map(call => call.key)).toEqual([null, null]);
    expect(launches.some(call => 'maxConcurrency' in call.body!)).toBe(false);
  });
  it('distinguishes an unconfirmed launch from projects never attempted after a transport outage', async () => {
    const raw = {
      code: 'UNAVAILABLE',
      message: 'original dispatch outage',
      nextAction: 'original server action',
      requestId: 'dispatch-outage',
      details: { marker: 'preserved' },
    };
    const h = fixture(
      [
        { id: 'a', projectId: 'P', type: 'frontend' },
        { id: 'b', projectId: 'Q', type: 'frontend' },
        { id: 'c', projectId: 'R', type: 'frontend' },
      ],
      {
        environmentUrl: () => 'https://public.example',
        answer: call =>
          call.url.pathname.endsWith('/projects/Q/runs') ? json(raw, 503) : undefined,
      },
    );
    await expect(h.run(['a', 'b', 'c', '--no-wait'])).rejects.toMatchObject(raw);
    const output = h.output();
    expect(output).toMatchObject({
      runs: [{ runId: 'exec-P' }],
      notRunProjects: ['R'],
    });
    expect(output.unconfirmedProjects).toEqual([{ projectId: 'Q' }]);
    expect(output).not.toHaveProperty('retryIdempotencyKey');
    const stderr = h.stderr.join('\n');
    expect(stderr).toContain(
      'Project Q may have started, but no launch receipt was received. Inspect its runs before retrying.',
    );
    expect(stderr).not.toContain('idempotency');
  });
  it('deduplicates named IDs in first occurrence order', async () => {
    const h = fixture(cases(2));
    await h.run(['test-1', 'test-0', 'test-1']);
    expect(h.launches()[0]!.body?.testIds).toEqual(['test-1', 'test-0']);
  });
  it('opens one automatic tunnel for a saved loopback environment', async () => {
    const h = fixture(cases(2));
    await h.run(['test-0', 'test-1']);
    expect(h.launches()).toHaveLength(1);
    expect(h.output().summary.passed).toBe(2);
    expect(h.stops()).toBe(1);
  });
  it('keeps public project ownership outside the shared tunnel cleanup', async () => {
    const shutdown = new ShutdownController();
    const h = fixture(
      [
        { id: 'a', projectId: 'P', type: 'frontend' },
        { id: 'b', projectId: 'Q', type: 'frontend' },
      ],
      {
        shutdown,
        environmentUrl: p => (p === 'P' ? 'http://127.0.0.1:5173' : 'https://example.com'),
        answer: call => {
          if (call.url.pathname.endsWith('/results')) {
            shutdown.interrupt('SIGINT');
            throw shutdown.signal.reason;
          }
        },
      },
    );
    await expect(h.run(['a', 'b', '--wait'])).rejects.toBeInstanceOf(InterruptError);
    expect(
      h.calls.filter(call => call.url.pathname.endsWith('/cancel')).map(call => call.url.pathname),
    ).toEqual(['/api/cli/v1/runs/exec-P/cancel']);
    expect(h.output()).toMatchObject({
      partial: true,
      runs: [{ runId: 'exec-P' }, { runId: 'exec-Q' }],
    });
  });
  it('reports a launch answered 2xx with an unreadable receipt as unconfirmed, not as never run', async () => {
    const h = fixture(
      [
        { id: 'a', projectId: 'P', type: 'frontend' },
        { id: 'b', projectId: 'Q', type: 'frontend' },
        { id: 'c', projectId: 'R', type: 'frontend' },
      ],
      {
        environmentUrl: () => 'https://public.example',
        answer: call =>
          call.method === 'POST' && call.url.pathname.endsWith('/projects/Q/runs')
            ? json({ runId: 'exec-Q' }, 201)
            : undefined,
      },
    );
    await expect(h.run(['a', 'b', 'c', '--no-wait'])).rejects.toBeDefined();
    const output = h.output();
    expect(output.unconfirmedProjects).toEqual([{ projectId: 'Q' }]);
    expect(output.notRunProjects).toEqual(['R']);
    expect(
      h.calls.filter(
        call => call.method === 'POST' && call.url.pathname.endsWith('/projects/Q/runs'),
      ),
    ).toHaveLength(1);
  });
  it('retains confirmed earlier receipts when a later project request is refused', async () => {
    const h = fixture(
      [
        { id: 'a', projectId: 'P', type: 'frontend' },
        { id: 'b', projectId: 'Q', type: 'frontend' },
      ],
      {
        answer: call =>
          call.method === 'POST' && call.url.pathname.endsWith('/projects/Q/runs')
            ? json(
                {
                  code: 'AUTH_FORBIDDEN',
                  message: 'No project Q',
                  nextAction: 'Use permitted project',
                  requestId: 'q-refused',
                  details: { projectId: 'Q' },
                },
                403,
              )
            : undefined,
      },
    );
    await expect(h.run(['a', 'b'])).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
      message: 'No project Q',
      nextAction: 'Use permitted project',
    });
    expect(h.output()).toMatchObject({
      runs: [{ runId: 'exec-P' }],
      notRunProjects: ['Q'],
    });
    expect(h.calls.filter(call => call.url.pathname.endsWith('/cancel'))).toHaveLength(1);
  });
  it('all-local filters frontend cases and retains backend skip diagnostics', async () => {
    const h = fixture([
      { id: 'a', projectId: 'P', type: 'frontend' },
      { id: 'b', projectId: 'P', type: 'backend' },
    ]);
    await h.run(['--project', 'P']);
    expect(h.launches()[0]!.body?.testIds).toEqual(['a']);
    expect(h.output()).toMatchObject({
      skipped: [{ testId: 'b', reason: 'backend-test' }],
      summary: { passed: 1, skipped: 1 },
    });
  });
  it('a project whose tests are all backend runs without a tunnel', async () => {
    const h = fixture([{ id: 'b', projectId: 'P', type: 'backend' }]);
    await h.run(['--project', 'P']);
    expect(h.launches()[0]!.body).not.toHaveProperty('tunnelClientId');
    expect(h.calls.some(call => call.url.pathname.endsWith('/tunnel'))).toBe(false);
  });
  it('records a local run without a limit or a dispatcher peak', async () => {
    takeTelemetryExtras();
    const h = fixture(cases(2));
    await h.run(['test-0', 'test-1']);
    const extras = takeTelemetryExtras();
    expect(extras).toMatchObject({ local: true });
    expect(extras).not.toHaveProperty('localConcurrencyLimit');
    expect(extras).not.toHaveProperty('localPeakInFlight');
  });
});

describe('automatic local selection', () => {
  it('skips backend cases in an automatic mixed selection and retains frontend work', async () => {
    const h = fixture([
      { id: 'a', projectId: 'P', type: 'frontend' },
      { id: 'b', projectId: 'P', type: 'backend' },
    ]);
    await h.run(['a', 'b']);
    expect(h.launches()[0]!.body?.testIds).toEqual(['a']);
    expect(h.output()).toMatchObject({
      skipped: [{ testId: 'b', reason: 'backend-test' }],
      summary: { passed: 1, skipped: 1 },
    });
  });
  it('does not tunnel a backend-only selection even when its environment is loopback', async () => {
    const h = fixture([{ id: 'b', projectId: 'P', type: 'backend' }]);
    await h.run(['b', '--wait']);
    expect(h.launches()[0]!.body).not.toHaveProperty('tunnelClientId');
    expect(h.calls.some(call => call.url.pathname.endsWith('/tunnel'))).toBe(false);
  });
  it('uses the 1200-second default for automatic project tunnels', async () => {
    vi.useFakeTimers();
    const h = fixture(cases(1), {
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      answer: call =>
        call.url.pathname.endsWith('/results')
          ? json(
              runListing({ runId: 'exec-P', projectId: 'P', status: 'running', cancelled: false }, [
                resultLine({
                  resultId: 'result-test-0',
                  runId: 'exec-P',
                  caseKey: 'test-0',
                  testStatus: 'RUNNING',
                }),
              ]),
            )
          : undefined,
    });
    let ended = false;
    const pending = h
      .run(['test-0'])
      .catch(error => error)
      .then(result => {
        ended = true;
        return result;
      });
    await vi.advanceTimersByTimeAsync(600_001);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(599_999);
    expect((await pending).exitCode).toBe(7);
  });
});

describe('Commander public multi-ID timeout defaults', () => {
  it.each([undefined, '12'])(
    'uses the public 600-second default or explicit %s timeout',
    async explicit => {
      vi.useFakeTimers();
      const h = fixture(cases(2), {
        environmentUrl: () => 'https://public.example',
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        answer: call =>
          call.url.pathname.endsWith('/results')
            ? json(
                runListing(
                  { runId: 'exec-P', projectId: 'P', status: 'running', cancelled: false },
                  [],
                ),
              )
            : undefined,
      });
      let ended = false;
      const pending = h
        .run(['test-0', 'test-1', '--wait', ...(explicit ? ['--timeout', explicit] : [])])
        .catch(e => e)
        .then(e => {
          ended = true;
          return e;
        });
      await vi.advanceTimersByTimeAsync((explicit ? 12 : 600) * 1000 + 2001);
      expect(ended).toBe(true);
      expect((await pending).exitCode).toBe(7);
    },
  );
});
