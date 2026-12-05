import { projectRun, runListing, resultCard } from '../../test/helpers/project-run.js';
import { resultLine } from '../../test/helpers/result-list.js';
import type { ProjectRunResponse } from '../lib/runs.types.js';
import type { ResultList } from '../lib/result/types.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCiCommand, runCiRun, type CiRunOptions } from './ci.js';
import { InterruptError } from '../lib/errors.js';
import { takeTelemetryExtras } from '../lib/telemetry.js';
import { ShutdownController } from '../lib/interrupt.js';
import type { RunStatus } from '../lib/runs.types.js';
import type { CiSummary } from '../lib/gh-output.js';
import { onFakeTimers } from '../../test/helpers/fake-timers.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A ready execution report in the server's shape, with the App's Markdown stand-in. */
function executionReport(runId: string) {
  const resultUrl = `https://portal.example.com/dashboard-v3/o/org/projects/project-1/execution/${runId}`;
  return {
    ready: true,
    report: {
      projectId: 'project-1',
      runId,
      projectName: 'Shop',
      orgId: 'org',
      stats: { passed: 1, failed: 0, blocked: 0, total: 1 },
      allPassed: true,
      narrative: 'Everything passed.',
      whatCouldBeBetter: null,
      recommendedNextStep: null,
      tests: [
        {
          id: 'run-a',
          title: 'Checkout',
          slug: 'CHK-001',
          status: 'PASSED',
          screenshotUrl: null,
          error: null,
          fix: null,
          resultUrl: `${resultUrl}/test/run-a`,
        },
      ],
      resultUrl,
    },
    markdown: `> [!TIP]\n> ### All checks passed\n\n[View Full Report ↗](${resultUrl})\n`,
  };
}

function nativeHarness(
  options: {
    launch?: ProjectRunResponse;
    listing?: ResultList;
    listingRead?: (runId: string) => Response | undefined;
    /** Names the project's environment list answers with. */
    environments?: string[];
    /**
     * A backend that read the CI fields echoes them; `false` plays an older
     * one, and `'no-preview'` one that echoes all but the preview environment.
     */
    echo?: boolean | 'no-preview';
    /** What GitHub answers for `GET /repos/{o}/{r}/commits/{sha}/pulls`. */
    pulls?: unknown;
    /**
     * What GitHub answers for `--wait-for-status`'s two reads, per round
     * (0-based; the last entry repeats): the commit's `statuses[]` and
     * `check_runs[]`. Absent ⇒ both empty.
     */
    signals?: Array<{ statuses?: unknown[]; checks?: unknown[] }>;
    /**
     * Make the environment-list read fail: an HTTP status with an error
     * envelope, or a signal that interrupts the request mid-flight.
     */
    envList?: { status: number; code: string; details?: Record<string, unknown> } | 'interrupt';
    /**
     * What `GET /tests/executions/{id}/report` answers, per call (0-based);
     * a `Response` is returned verbatim (an older backend's 404). Absent ⇒
     * the route is unexpected, like any other unknown request.
     */
    report?: (call: number) => unknown;
    /** Override a `GET /runs/{id}` read; `undefined` keeps the default. */
    runRead?: (runId: string) => Response | undefined;
    /** Refuse the whole batch at `POST /tests/batch/run` with this error envelope. */
    batchRefusal?: { status: number; code: string; details?: Record<string, unknown> };
  } = {},
) {
  const environments = options.environments ?? ['default', 'pr-42', 'staging'];
  const echo = options.echo ?? true;
  const dir = mkdtempSync(join(tmpdir(), 'ci-run-'));
  dirs.push(dir);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const calls: { path: string; method: string; body?: Record<string, unknown> }[] = [];
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let reportCalls = 0;
  let signalReads = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const path = url.pathname.replace('/api/cli/v1', '');
    const method = init.method ?? 'GET';
    if (url.hostname === 'api.github.com') {
      calls.push({ path: `github:${path}`, method });
      let answer: unknown = options.pulls ?? [];
      if (/\/commits\/[^/]+\/(status|check-runs)$/.test(path)) {
        // Both endpoints are read per round; the round advances after the pair.
        const rounds = options.signals ?? [];
        const round = rounds[Math.min(signalReads >> 1, Math.max(rounds.length - 1, 0))] ?? {};
        signalReads++;
        answer = path.endsWith('/check-runs')
          ? { check_runs: round.checks ?? [] }
          : { statuses: round.statuses ?? [] };
      }
      return new Response(JSON.stringify(answer), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body =
      typeof init.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({ path, method, body });
    let response: unknown;
    if (method === 'POST' && /^\/projects\/[^/]+\/runs\/dry-run$/.test(path)) {
      return new Response(
        JSON.stringify({
          projectId: 'project-1',
          total: 1,
          tests: [{ testId: 'a', title: 'Checkout', requested: true }],
          held: [],
          environment:
            body?.previewName !== undefined
              ? { name: body.previewName }
              : { id: 'env-0', name: 'default' },
          createsEnvironment: body?.previewName !== undefined,
          targetUrl: body?.targetUrl ?? 'https://app.example.com',
          credits: 0.5,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'POST' && /^\/projects\/[^/]+\/runs$/.test(path)) {
      if (options.batchRefusal) {
        return new Response(
          JSON.stringify({
            code: options.batchRefusal.code,
            message: `batch refused (${options.batchRefusal.code})`,
            nextAction: 'n/a',
            requestId: 'req-batch',
            details: options.batchRefusal.details ?? {},
          }),
          { status: options.batchRefusal.status, headers: { 'content-type': 'application/json' } },
        );
      }
      const base =
        options.launch ??
        projectRun({
          runId: 'exec-1',
          projectId: 'project-1',
          environment: { id: 'env-0', name: 'default' },
          targetUrl: 'https://app.example.com',
        });
      response = echo
        ? {
            ...base,
            ...(body?.targetUrl !== undefined ? { targetUrl: body.targetUrl } : {}),

            ...(body?.previewName !== undefined && echo !== 'no-preview'
              ? { environment: { id: 'env-preview', name: body.previewName } }
              : body?.environment
                ? { environment: { id: 'env-selected', name: body.environment } }
                : {}),
          }
        : base;
    } else if (path.startsWith('/runs/') && options.runRead) {
      const result = options.runRead(path.slice('/runs/'.length));
      if (result) return result;
      throw new Error(`Unexpected result card ${path}`);
    } else if (path === '/results') {
      now += 1000;
      const overridden = options.listingRead?.(url.searchParams.get('run')!);
      if (overridden) return overridden;
      response =
        options.listing ??
        runListing(
          { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
          [
            resultLine({
              runId: 'exec-1',
              resultId: 'run-a',
              caseKey: 'a',
              title: 'Checkout',
              testStatus: 'PASSED',
            }),
          ],
        );
    } else if (/^\/tests\/executions\/[^/]+\/report$/.test(path) && options.report) {
      const answer = options.report(reportCalls++);
      if (answer instanceof Response) return answer;
      response = answer;
    } else if (/^\/projects\/[^/]+$/.test(path)) response = { type: 'frontend' };
    else if (path === '/tests')
      response = { items: [{ id: 'a', title: 'Checkout' }], nextToken: null };
    else if (path.startsWith('/tests/'))
      response = { id: path.slice('/tests/'.length), type: 'frontend', title: 'Checkout' };
    // 0.14.0 reads the project's environments before a batch (automatic
    // tunnel discovery; also under --dry-run). A public default needs none.
    else if (/^\/projects\/[^/]+\/env$/.test(path) && method === 'GET') {
      if (options.envList === 'interrupt') throw new InterruptError('SIGTERM');
      if (options.envList !== undefined) {
        return new Response(
          JSON.stringify({
            code: options.envList.code,
            message: `env list refused (${options.envList.code})`,
            nextAction: 'n/a',
            requestId: 'req-env',
            details: options.envList.details ?? {},
          }),
          { status: options.envList.status, headers: { 'content-type': 'application/json' } },
        );
      }
      response = {
        environments: environments.map((name, i) => ({
          id: `env-${i}`,
          name,
          url: 'https://app.example.com',
          isDefault: i === 0,
          signIn: { mode: 'account', username: 'qa@example.com' },
        })),
      };
    } else throw new Error(`Unexpected request: ${method} ${path}`);
    return new Response(JSON.stringify(response), {
      status: method === 'POST' ? 202 : 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const env = {
    TESTSPRITE_API_KEY: 'sk-user-test',
    TESTSPRITE_API_URL: 'http://localhost:13599',
    GITHUB_ACTIONS: 'true',
    GITHUB_OUTPUT: join(dir, 'outputs'),
    GITHUB_STEP_SUMMARY: join(dir, 'job.md'),
    // Set by the execution-report tests only; absent means "no RUNNER_TEMP".
    RUNNER_TEMP: undefined as string | undefined,
  };
  const opts: CiRunOptions = {
    profile: 'default',
    output: 'json',
    debug: false,
    projectId: 'project-1',
    timeoutSeconds: 180,
    maxConcurrency: 50,
    summaryFile: join(dir, 'summary.json'),
  };
  const deps = {
    env,
    fetchImpl,
    // The preview is up: its host resolves to a public address and answers 200.
    targetUrlProbeDeps: {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
    },
    stdout: (line: string) => stdout.push(line),
    stderr: (line: string) => stderr.push(line),
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  return {
    dir,
    opts,
    deps,
    stdout,
    stderr,
    calls,
    /** The batch dispatches only — metadata reads are not the contract under test. */
    dispatches: () =>
      calls.filter(c => c.method === 'POST' && /^\/projects\/[^/]+\/runs$/.test(c.path)),
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned summary path under this test's mkdtemp directory; no external path input.
    summary: () => JSON.parse(readFileSync(opts.summaryFile!, 'utf8')) as CiSummary,
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned output fixture under this test's mkdtemp directory, not the host GITHUB_OUTPUT.
    outputs: () => readFileSync(env.GITHUB_OUTPUT, 'utf8'),
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned job-summary fixture under this test's mkdtemp directory, not the host environment.
    job: () => readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'),
    json: () => JSON.parse(stdout.join('\n')) as { summary: CiSummary; results: unknown[] },
  };
}

// Shared by the pull-request-context and telemetry suites.
const SHA = 'a'.repeat(40);
const PREVIEW = 'https://gym-web-abc123-team.vercel.app';
/** A public address written as an IP, so the entry-point run resolves no name before its stubbed fetch answers. */
const PUBLIC_ADDRESS = 'https://93.184.216.34';

/* eslint-disable security/detect-non-literal-fs-filename -- All paths belong to this suite's isolated temporary directory. */
describe('ci run loopback targets through the CLI entry', () => {
  function run(args: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'ci-run-entry-'));
    dirs.push(dir);
    const output = join(dir, 'outputs');
    writeFileSync(output, 'previous=value\n');
    const preload = `
globalThis.fetch = async (input, init = {}) => {
  // The preview address is up.
  if (new URL(String(input)).hostname === '93.184.216.34') return new Response(null, { status: 200 });
  const path = new URL(String(input)).pathname.replace('/api/cli/v1', '');
  const method = init.method ?? 'GET';
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  process.stderr.write('FETCH ' + JSON.stringify({ path, method, body }) + '\\n');
  if (path === '/telemetry') return new Response(null, { status: 204 });
  let response;
  if (method === 'GET' && path === '/projects/project-1/env') {
    response = { environments: [{ name: 'staging', url: 'http://localhost:3000', isDefault: true }] };
  } else if (method === 'POST' && path === '/projects/project-1/runs') {
    response = {
      runId: 'exec-1', projectId: 'project-1', total: 0, enqueuedAt: '2026-09-18T00:00:00Z', autoHeal: true,
      blocked: [], held: [], environment: { id: 'env-1', name: body.environment || 'staging' }, targetUrl: body.targetUrl || null
    };
  } else if (method === 'GET' && path === '/results') {
    response = { run: { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false, created: '2026-09-18T00:00:00Z', modified: '2026-09-18T00:00:00Z', targetUrl: null, portalUrl: null }, results: [] };
  } else if (method === 'GET' && path === '/projects/project-1') {
    response = { id: 'project-1', type: 'frontend' };
  } else if (method === 'GET' && path === '/tests') {
    response = { items: [{ id: 'fe', title: 'Checkout' }], nextToken: null };
  } else if (method === 'GET' && path === '/tests/fe') {
    response = { id: 'fe', type: 'frontend', title: 'Checkout' };
  } else {
    throw new Error('Unexpected request: ' + method + ' ' + path);
  }
  return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } });
};`;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(preload)}`,
        fileURLToPath(new URL('../../dist/index.js', import.meta.url)),
        'ci',
        'run',
        '--project',
        'project-1',
        ...args,
      ],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          HOME: dir,
          USERPROFILE: dir,
          TESTSPRITE_API_KEY: 'sk-user-test',
          TESTSPRITE_API_URL: 'https://api.example.com',
          TESTSPRITE_NO_TELEMETRY: '0',
          DO_NOT_TRACK: '0',
          TESTSPRITE_NO_UPDATE_NOTIFIER: '1',
          GITHUB_ACTIONS: 'true',
          GITHUB_EVENT_NAME: undefined,
          GITHUB_EVENT_PATH: undefined,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: undefined,
        },
      },
    );
    expect(result.error).toBeUndefined();
    return {
      ...result,
      outputs: readFileSync(output, 'utf8'),
      calls: result.stderr
        .split('\n')
        .filter(line => line.startsWith('FETCH '))
        .map(
          line =>
            JSON.parse(line.slice(6)) as {
              path: string;
              method: string;
              body?: Record<string, unknown>;
            },
        ),
    };
  }

  it.each<[string, string[]]>([
    ['localhost', ['--target-url', 'http://localhost:3000']],
    ['IPv4 loopback', ['--target-url', 'http://127.0.0.1:3000']],
    ['IPv6 loopback', ['--target-url', 'http://[::1]:3000']],
    ['named environment', ['--env', 'staging']],
    ['default environment', []],
    ['explicit dry run', ['--target-url', 'http://localhost:3000', '--dry-run']],
    ['environment dry run', ['--env', 'staging', '--dry-run']],
    ['explicit concurrency', ['--target-url', 'http://localhost:3000', '--max-concurrency', '5']],
  ])('refuses %s before opening a tunnel or dispatching', (_label, args) => {
    const result = run(args);
    expect(result.status, result.stderr).toBe(5);
    expect(result.stderr).toContain('run --project <id> --env <name> --wait');
    expect(result.stderr).not.toMatch(
      /--max-concurrency|--local|opening a tunnel|Would open a tunnel/,
    );
    // A refused gate still writes its step outputs, as zeros; a preview writes nothing.
    expect(result.outputs).toBe(
      args.includes('--dry-run')
        ? 'previous=value\n'
        : 'previous=value\ntotal=0\npassed=0\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
    );
    expect(
      result.calls.filter(call => call.path !== '/telemetry').every(call => call.method === 'GET'),
    ).toBe(true);
    if (!args.includes('--dry-run')) {
      expect(result.calls.find(call => call.path === '/telemetry')?.body).toMatchObject({
        ciRunOutcome: 'refused_loopback',
      });
    } else {
      // A preview is not reported as a run.
      expect(result.calls.find(call => call.path === '/telemetry')).toBeUndefined();
    }
  });

  it('keeps the malformed loopback error and writes zero outputs', () => {
    const result = run(['--target-url', 'http://localhost:3000/app?tab=1']);
    expect(result.status, result.stderr).toBe(5);
    expect(result.stderr).toContain('a query, fragment or credentials may not');
    expect(result.outputs).toBe(
      'previous=value\ntotal=0\npassed=0\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
    );
  });

  it('a public override of a loopback environment is dispatched, not refused', () => {
    const result = run(['--env', 'staging', '--target-url', PUBLIC_ADDRESS, '--allow-empty']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('publicly reachable target URL');
    expect(
      result.calls.filter(call => call.method === 'POST' && call.path !== '/telemetry'),
    ).toMatchObject([
      {
        path: '/projects/project-1/runs',
        body: { admission: 'all', targetUrl: PUBLIC_ADDRESS },
      },
    ]);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename */

function githubEnv(
  h: ReturnType<typeof nativeHarness>,
  event: string,
  payload: unknown,
  extra: Record<string, string> = {},
) {
  const eventPath = join(h.dir, 'event.json');
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned event fixture under this test's mkdtemp directory.
  writeFileSync(eventPath, JSON.stringify(payload));
  return {
    ...h.deps,
    env: {
      ...h.deps.env,
      GITHUB_EVENT_NAME: event,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REPOSITORY: 'acme/storefront',
      ...extra,
    },
  };
}

describe('ci run', () => {
  it('names the run on stderr right after the dispatch, before the wait', async () => {
    const h = nativeHarness({
      launch: projectRun({
        runId: 'exec_1',
        projectId: 'project-1',
        total: 2,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec_1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec_1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
          resultLine({
            runId: 'exec_1',
            resultId: 'run-b',
            caseKey: 'b',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun({ ...h.opts, output: 'text' }, h.deps);
    const dispatched = h.stderr.findIndex(line => line === 'Run exec_1');
    expect(dispatched).toBeGreaterThanOrEqual(0);
    expect(h.calls.findIndex(call => call.path === '/results')).toBeGreaterThan(
      h.calls.findIndex(call => call.method === 'POST'),
    );
    expect(h.stderr.filter(line => line === 'Run exec_1')).toHaveLength(1);
  });

  it('waits out a network outage after the dispatch and publishes the verdict', async () => {
    // The harness keeps its own clock for the poll's sleeps; the HTTP
    // client's retry waits run on these fake timers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // The dispatch answers; the first eight reads of the result (two of the
      // HTTP client's bursts of four) hit a dead network.
      let reads = 0;
      const h = nativeHarness({
        listingRead: () => {
          reads += 1;
          if (reads <= 8) throw new TypeError('fetch failed');
          return undefined;
        },
      });
      const pending = runCiRun(h.opts, h.deps).catch((caught: unknown) => caught);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(await pending).not.toBeInstanceOf(Error);
      expect(reads).toBe(9);
      expect(h.summary()).toMatchObject({ total: 1, passed: 1, failed: 0, timedOut: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('dispatches all tests, waits, and publishes one consistent summary', async () => {
    const h = nativeHarness();
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Seeds only the harness output file in its fresh mkdtemp directory.
    writeFileSync(h.deps.env.GITHUB_OUTPUT, 'previous=value\n');
    await runCiRun(h.opts, h.deps);
    expect(h.dispatches()[0]).toEqual({
      path: '/projects/project-1/runs',
      method: 'POST',
      body: { maxConcurrency: 50, admission: 'all' },
    });
    expect(h.calls.some(c => c.path === '/results')).toBe(true);
    expect(h.summary()).toMatchObject({ total: 1, passed: 1, failed: 0, skipped: 0, timedOut: 0 });
    expect(h.json().summary).toEqual(h.summary());
    // The server's heal decision is in the launch it answers with, and not in the output.
    const printed = JSON.stringify(h.json());
    expect(printed).toContain('"runId":"exec-1"');
    expect(printed).not.toContain('autoHeal');
    expect(h.outputs()).toBe(
      'previous=value\ntotal=1\npassed=1\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
    );
    expect(h.job()).toContain('| Checkout | passed | run-a |');
    expect(h.calls.every(c => c.method === 'GET' || /^\/projects\/[^/]+\/runs$/.test(c.path))).toBe(
      true,
    );
  });

  const held = { testId: 'busy', runId: 'other-exec', resultId: 'other-result' };
  const incompatibleHeld = (total = 1) =>
    nativeHarness({
      launch: projectRun({ runId: 'exec-1', projectId: 'project-1', total, held: [held] }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        total
          ? [
              resultLine({
                runId: 'exec-1',
                resultId: 'run-a',
                caseKey: 'a',
                title: 'Checkout',
                testStatus: 'PASSED',
              }),
            ]
          : [],
      ),
      runRead: () =>
        new Response(JSON.stringify(resultCard({ ...held, projectId: 'other-project' }))),
    });

  it.each([false, true])(
    'retains incompatible held references as skipped; strict=%s',
    async strict => {
      const h = incompatibleHeld();
      const promise = runCiRun({ ...h.opts, failOnSkipped: strict }, h.deps);
      if (strict) await expect(promise).rejects.toMatchObject({ exitCode: 1 });
      else await promise;
      expect(h.summary()).toMatchObject({ total: 2, passed: 1, failed: 0, skipped: 1 });
      expect(h.json()).toMatchObject({ runs: [{ held: [held] }], skipped: [held] });
      expect(h.outputs()).toContain('skipped=1\n');
      expect(h.job()).toContain('1 skipped');
      expect(h.calls.filter(c => c.method === 'POST')).toHaveLength(1);
    },
  );

  // Outside a pull request the preview address is the run's own target. A held
  // result joins only when its card names that target, or another target's
  // verdict would stand in for this run's.
  const heldAt = (target: string | null) =>
    nativeHarness({
      launch: projectRun({ runId: 'exec-1', projectId: 'project-1', held: [held] }),
      runRead: () =>
        new Response(
          JSON.stringify(
            resultCard({
              ...held,
              projectId: 'project-1',
              targetUrl: target,
              environment: { id: 'env-0', name: 'default' },
            }),
          ),
        ),
      listingRead: runId =>
        runId === held.runId
          ? new Response(
              JSON.stringify(
                runListing(
                  {
                    runId: held.runId,
                    projectId: 'project-1',
                    status: 'finished',
                    cancelled: false,
                  },
                  [
                    resultLine({
                      runId: held.runId,
                      resultId: held.resultId,
                      caseKey: 'busy',
                      title: 'Busy',
                      testStatus: 'PASSED',
                    }),
                  ],
                ),
              ),
            )
          : undefined,
    });

  it.each(['https://other.example.com', null])(
    'skips a held result whose target %s is not the --target-url',
    async target => {
      const h = heldAt(target);
      await runCiRun({ ...h.opts, targetUrl: PREVIEW }, h.deps);
      expect(h.dispatches()[0]!.body).toMatchObject({ targetUrl: PREVIEW });
      expect(h.summary()).toMatchObject({ total: 2, passed: 1, skipped: 1 });
      expect(h.stderr.join('\n')).toContain('its run or target does not match');
      expect(h.calls.some(c => c.path === '/results' && c.method === 'GET')).toBe(true);
      expect(h.calls.filter(c => c.path === `/runs/${held.resultId}`)).toHaveLength(1);
    },
  );

  it('joins a held result whose target is the --target-url', async () => {
    const h = heldAt(PREVIEW);
    await runCiRun({ ...h.opts, targetUrl: PREVIEW }, h.deps);
    expect(h.summary()).toMatchObject({ total: 2, passed: 2, skipped: 0 });
    expect(h.stderr.join('\n')).toContain(`Joined run ${held.runId} for result ${held.resultId}.`);
  });

  it.each(['empty project', 'all incompatible held'] as const)(
    '%s fails with 5 after publishing outputs, unless explicitly allowed',
    async label => {
      const h =
        label === 'empty project'
          ? nativeHarness({
              launch: projectRun({ runId: 'exec-1', projectId: 'project-1', total: 0 }),
              listing: runListing({ runId: 'exec-1', status: 'finished', cancelled: false }, []),
            })
          : incompatibleHeld(0);
      await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 5 });
      expect(h.outputs()).toContain('passed=0\n');
      expect(h.summary().total).toBe(label === 'empty project' ? 0 : 1);
      await runCiRun({ ...h.opts, allowEmpty: true }, h.deps);
    },
  );

  it('--allow-empty does not override --fail-on-skipped', async () => {
    const h = incompatibleHeld(0);
    await expect(
      runCiRun({ ...h.opts, allowEmpty: true, failOnSkipped: true }, h.deps),
    ).rejects.toMatchObject({ exitCode: 1 });
  });

  it.each([false, true])('missing ids always fail with 4 (allow-empty=%s)', async allowEmpty => {
    const h = nativeHarness({ batchRefusal: { status: 404, code: 'NOT_FOUND' } });
    await expect(runCiRun({ ...h.opts, allowEmpty }, h.deps)).rejects.toMatchObject({
      exitCode: 4,
      code: 'NOT_FOUND',
      message: 'batch refused (NOT_FOUND)',
    });
    expect(h.summary()).toMatchObject({ passed: 0 });
  });

  it('a project request containing a missing ID is refused before any partial dispatch', async () => {
    const h = nativeHarness({
      batchRefusal: { status: 404, code: 'NOT_FOUND', details: { testId: 'gone' } },
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({
      exitCode: 4,
      details: { testId: 'gone' },
    });
    expect(h.calls.some(c => c.path === '/results')).toBe(false);
  });

  it.each(['failed', 'blocked', 'cancelled'] as RunStatus[])(
    '%s results fail after writing every output',
    async status => {
      const h = nativeHarness({
        listing: runListing(
          { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
          [
            resultLine({
              runId: 'exec-1',
              resultId: 'run-a',
              caseKey: 'a',
              title: 'Checkout',
              testStatus: status.toUpperCase() as 'FAILED',
              error: status === 'failed' ? 'checkout failed' : null,
            }),
          ],
        ),
      });
      await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 1 });
      expect(h.summary()).toMatchObject({
        total: 1,
        failed: status === 'failed' ? 1 : 0,
        ...(status === 'cancelled' ? { cancelled: 1 } : {}),
        skipped: 0,
        ...(status === 'blocked' ? { blocked: 1 } : {}),
      });
      expect(h.outputs()).toContain(`failedOnly=${status === 'failed' ? 1 : 0}\n`);
      if (status === 'blocked') {
        expect(h.outputs()).toContain('blocked=1\n');
        expect(h.job()).toContain('0 failed, 1 blocked');
      }
      if (status === 'failed') expect(h.summary().results[0]!.error).toBe('checkout failed');
      expect(h.json().summary).toEqual(h.summary());
      expect(h.outputs()).toContain('failed=1\n');
      expect(h.stderr.some(s => s.startsWith('::error'))).toBe(true);
    },
  );

  it('preserves project environment refusal details without classifying them as held', async () => {
    const h = nativeHarness({
      environments: ['default', 'missing'],
      batchRefusal: {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { field: 'environment', supplied: 'missing' },
      },
    });
    await expect(runCiRun({ ...h.opts, environment: 'missing' }, h.deps)).rejects.toMatchObject({
      exitCode: 5,
      message: 'batch refused (VALIDATION_ERROR)',
      details: { field: 'environment', supplied: 'missing' },
    });
    expect(h.calls.some(c => c.path === '/results')).toBe(false);
  });

  it('passes the chosen environment and never resends held tests', async () => {
    const h = incompatibleHeld();
    await runCiRun({ ...h.opts, environment: 'pr-42' }, h.deps);
    const posts = h.calls.filter(c => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body?.environment).toBe('pr-42');
    expect(h.summary()).toMatchObject({ total: 2, passed: 1, skipped: 1 });
  });

  it('reports timed-out execution results with exit 7, separately from held skips', async () => {
    const h = nativeHarness({
      launch: projectRun({ runId: 'exec-1', projectId: 'project-1', held: [held] }),
      runRead: () =>
        new Response(JSON.stringify(resultCard({ ...held, projectId: 'other-project' }))),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'running', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'RUNNING',
          }),
        ],
      ),
    });
    await expect(runCiRun({ ...h.opts, timeoutSeconds: 1 }, h.deps)).rejects.toMatchObject({
      exitCode: 7,
    });
    expect(h.summary()).toMatchObject({ total: 2, passed: 0, skipped: 1, timedOut: 1 });
    expect(h.outputs()).toContain('timedOut=1');
  });

  it('honors the case-insensitive substring filter without counting excluded tests as skipped', async () => {
    const h = nativeHarness();
    await runCiRun({ ...h.opts, nameFilter: 'CHECK' }, h.deps);
    expect(h.calls.find(c => c.method === 'POST')?.body?.testIds).toEqual(['a']);
    expect(h.summary()).toMatchObject({ total: 1, passed: 1, skipped: 0 });
  });

  it('does not turn held verification authentication failure into a skipped test', async () => {
    const h = nativeHarness({
      launch: projectRun({ runId: 'exec-1', projectId: 'project-1', held: [held] }),
      runRead: () =>
        new Response(
          JSON.stringify({
            code: 'AUTH_INVALID',
            message: 'expired',
            nextAction: 'login',
            requestId: 'auth-held',
          }),
          { status: 401 },
        ),
    });
    await expect(runCiRun({ ...h.opts, allowEmpty: true }, h.deps)).rejects.toMatchObject({
      exitCode: 3,
      message: 'expired',
    });
    expect(h.summary().skipped).toBe(0);
  });

  it('retains operational poll errors and publishes their diagnostics', async () => {
    const h = nativeHarness();
    const original = h.deps.fetchImpl.getMockImplementation()!;
    h.deps.fetchImpl.mockImplementation(async (input, init) => {
      if (String(input).includes('/results')) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'AUTH_INVALID',
              message: 'expired',
              nextAction: '',
              requestId: 'test',
              details: {},
            },
          }),
          { status: 401 },
        );
      }
      return original(input, init);
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 3 });
    expect(h.summary()).toMatchObject({
      total: 0,
      failed: 0,
      runFailures: [{ runId: 'exec-1', status: 'error' }],
    });
    expect(h.outputs()).toContain('failed=1');
    expect(h.job()).toContain('expired');
    expect(h.stderr.join('\n')).toContain('::error title=TestSprite run exec-1::expired');
  });

  it('an unmatched filter emits an empty summary without dispatching', async () => {
    const h = nativeHarness();
    await expect(
      runCiRun({ ...h.opts, nameFilter: 'does-not-exist' }, h.deps),
    ).rejects.toMatchObject({ exitCode: 5 });
    expect(h.calls.filter(c => c.method === 'POST')).toHaveLength(0);
    expect(h.summary()).toEqual({
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      timedOut: 0,
      results: [],
    });
  });

  it('continues after artifact write failures without hiding a test failure', async () => {
    const h = nativeHarness({
      listing: runListing({ runId: 'exec-1', status: 'finished', cancelled: false }, [
        resultLine({
          runId: 'exec-1',
          resultId: 'run-a',
          caseKey: 'a',
          testStatus: 'FAILED',
          error: 'checkout failed',
        }),
      ]),
    });
    h.deps.env.GITHUB_OUTPUT = h.dir;
    h.deps.env.GITHUB_STEP_SUMMARY = h.dir;
    await expect(runCiRun({ ...h.opts, summaryFile: h.dir }, h.deps)).rejects.toMatchObject({
      exitCode: 1,
    });
    expect(h.stderr.filter(s => s.includes('could not'))).toHaveLength(3);
    expect(h.json().summary.failed).toBe(1);
  });

  it('writes step outputs even outside Actions without other artifacts enabled', async () => {
    const h = nativeHarness();
    h.deps.env.GITHUB_ACTIONS = 'false';
    await runCiRun({ ...h.opts, summaryFile: undefined }, h.deps);
    expect(h.outputs()).toContain('passed=1');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Checks absence of the harness job-summary fixture under its own mkdtemp directory.
    expect(existsSync(h.deps.env.GITHUB_STEP_SUMMARY)).toBe(false);
  });

  it('writes opt-in JUnit before a failing gate', async () => {
    const h = nativeHarness({
      listing: runListing({ runId: 'exec-1', status: 'finished', cancelled: false }, [
        resultLine({
          runId: 'exec-1',
          resultId: 'run-a',
          caseKey: 'a',
          testStatus: 'FAILED',
          error: 'checkout failed',
        }),
      ]),
    });
    const reportFile = join(h.dir, 'junit.xml');
    await expect(
      runCiRun({ ...h.opts, report: 'junit', reportFile }, h.deps),
    ).rejects.toMatchObject({ exitCode: 1 });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- reportFile is the fixed junit.xml basename joined to this test's mkdtemp directory.
    expect(readFileSync(reportFile, 'utf8')).toContain('<testcase');
    expect(h.summary().failed).toBe(1);
  });

  it('an unwritable JUnit file cannot mask a failed gate or suppress summaries', async () => {
    const h = nativeHarness({
      listing: runListing({ runId: 'exec-1', status: 'finished', cancelled: false }, [
        resultLine({
          runId: 'exec-1',
          resultId: 'run-a',
          caseKey: 'a',
          testStatus: 'FAILED',
          error: 'checkout failed',
        }),
      ]),
    });
    await expect(
      runCiRun({ ...h.opts, report: 'junit', reportFile: h.dir }, h.deps),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(h.summary().failed).toBe(1);
    expect(h.outputs()).toContain('failed=1');
  });

  it('dry-run neither dispatches nor writes artifacts, even with JUnit requested', async () => {
    const h = nativeHarness();
    const reportFile = join(h.dir, 'junit.xml');
    await runCiRun({ ...h.opts, dryRun: true, report: 'junit', reportFile }, h.deps);
    // It reads the environments, then asks the server what the run would start.
    expect(h.dispatches()).toEqual([]);
    const writes = h.calls.filter(c => c.method !== 'GET');
    expect(writes).toEqual([
      { path: '/projects/project-1/runs/dry-run', method: 'POST', body: { admission: 'all' } },
    ]);
    expect(JSON.parse(h.stdout.join('\n'))).toEqual({
      dryRun: true,
      projects: [
        {
          projectId: 'project-1',
          total: 1,
          tests: [{ testId: 'a', title: 'Checkout', requested: true }],
          held: [],
          environment: { id: 'env-0', name: 'default' },
          createsEnvironment: false,
          targetUrl: 'https://app.example.com',
          credits: 0.5,
          tunnel: false,
        },
      ],
      credits: 0.5,
    });
    for (const path of [
      reportFile,
      h.opts.summaryFile!,
      h.deps.env.GITHUB_OUTPUT,
      h.deps.env.GITHUB_STEP_SUMMARY,
    ])
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- All four paths are harness-created artifact paths under the same fresh mkdtemp directory.
      expect(existsSync(path)).toBe(false);
  });

  it('requires a project before making any requests', async () => {
    const h = nativeHarness();
    await expect(runCiRun({ ...h.opts, projectId: undefined }, h.deps)).rejects.toMatchObject({
      exitCode: 5,
    });
    expect(h.deps.fetchImpl).not.toHaveBeenCalled();
  });

  it('an explicit project wins over TESTSPRITE_PROJECT_ID', async () => {
    const h = nativeHarness();
    await runCiRun(h.opts, { ...h.deps, env: { ...h.deps.env, TESTSPRITE_PROJECT_ID: 'other' } });
    expect(h.dispatches()[0]!.path).toBe('/projects/project-1/runs');
  });

  it.each([
    { timeoutSeconds: 0 },
    { timeoutSeconds: 3601 },
    { timeoutSeconds: Number.NaN },
    { maxConcurrency: 0 },
    { maxConcurrency: 101 },
    { maxConcurrency: 1.5 },
    { environment: '   ' },
    { reportFile: 'results.xml' },
  ])('rejects invalid options before dispatch: %j', async invalid => {
    const h = nativeHarness();
    await expect(runCiRun({ ...h.opts, ...invalid }, h.deps)).rejects.toMatchObject({
      exitCode: 5,
    });
    expect(h.deps.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([['unexpected'], [' --env', 'pr-415']])(
    'rejects extra positional arguments before dispatch: %j',
    async (...extra) => {
      const h = nativeHarness();
      const ci = createCiCommand(h.deps);
      ci.commands
        .find(command => command.name() === 'run')!
        .exitOverride()
        .configureOutput({ writeErr: () => {} });
      const program = new Command().addCommand(ci);
      await expect(
        program.parseAsync(['node', 'testsprite', 'ci', 'run', '--project', 'project-1', ...extra]),
      ).rejects.toMatchObject({ code: 'commander.excessArguments' });
      expect(h.deps.fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('wires Commander options, globals, project env default, and implicit wait', async () => {
    const h = nativeHarness();
    const program = new Command().option('--output <mode>').addCommand(
      createCiCommand({
        ...h.deps,
        env: { ...h.deps.env, TESTSPRITE_PROJECT_ID: 'env-project' },
      }),
    );
    await program.parseAsync([
      'node',
      'testsprite',
      '--output',
      'json',
      'ci',
      'run',
      '--all',
      '--env',
      'pr-42',
      '--summary-file',
      h.opts.summaryFile!,
    ]);
    expect(h.dispatches()[0]!.body).toEqual({
      maxConcurrency: 50,
      environment: 'pr-42',
      admission: 'all',
    });
    expect(h.summary().passed).toBe(1);
    expect(h.json().summary).toEqual(h.summary());
  });
});

describe('ci run — pull request context and single-run admission', () => {
  it('in a pull_request job, --env + --target-url runs in github-pr-<N>, stamped with the PR', async () => {
    const h = nativeHarness();
    const deps = githubEnv(h, 'pull_request', {
      pull_request: { number: 42, draft: false, head: { sha: SHA, ref: 'feat/x' } },
    });
    await runCiRun({ ...h.opts, environment: 'staging', targetUrl: PREVIEW }, deps);
    expect(h.dispatches()[0]!.body).toEqual({
      maxConcurrency: 50,
      environment: 'staging',
      targetUrl: PREVIEW,
      admission: 'all',
      previewName: 'github-pr-42',
      githubTrigger: {
        repoOwner: 'acme',
        repoName: 'storefront',
        prNumber: 42,
        branchName: 'feat/x',
        commitSha: SHA,
      },
    });
    expect(h.summary()).toMatchObject({ total: 1, passed: 1 });
  });

  it('a backend that does not echo the preview environment is refused: the accepted tests may have run outside it', async () => {
    const h = nativeHarness({ echo: 'no-preview' });
    const deps = githubEnv(h, 'pull_request', {
      pull_request: { number: 42, draft: false, head: { sha: SHA, ref: 'feat/x' } },
    });
    await expect(
      runCiRun({ ...h.opts, environment: 'staging', targetUrl: PREVIEW }, deps),
    ).rejects.toMatchObject({
      exitCode: 7,
      message: 'Run exec-1 did not confirm the requested previewName.',
      details: { field: 'previewName' },
    });
  });

  it('without --env the run is still stamped with the PR but asks for no preview environment', async () => {
    const h = nativeHarness();
    const deps = githubEnv(h, 'pull_request', { pull_request: { number: 42, head: { sha: SHA } } });
    await runCiRun({ ...h.opts, targetUrl: PREVIEW }, deps);
    const body = h.dispatches()[0]!.body!;
    expect(body.previewName).toBeUndefined();
    expect(body.githubTrigger).toMatchObject({ prNumber: 42 });
    expect(body.admission).toBe('all');
  });

  it('skips a draft pull request with a notice and dispatches nothing', async () => {
    const h = nativeHarness();
    const deps = githubEnv(h, 'pull_request', {
      pull_request: { number: 7, draft: true, head: { sha: SHA } },
    });
    await runCiRun({ ...h.opts, environment: 'staging', targetUrl: PREVIEW }, deps);
    expect(h.dispatches()).toEqual([]);
    expect(h.stderr.some(s => s.startsWith('::notice') && s.includes('draft'))).toBe(true);
    // A later step reading `steps.<id>.outputs.passed` sees a number, not ''.
    expect(h.outputs()).toBe(
      'total=0\npassed=0\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
    );
    // Nothing ran, so nothing else describes a run.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned summary path under this test's mkdtemp directory; no external path input.
    expect(existsSync(h.opts.summaryFile!)).toBe(false);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned job-summary fixture under this test's mkdtemp directory, not the host environment.
    expect(existsSync(h.deps.env.GITHUB_STEP_SUMMARY)).toBe(false);
  });

  it('--dry-run on a draft pull request says it would skip, and writes no step output', async () => {
    const h = nativeHarness();
    const deps = githubEnv(h, 'pull_request', {
      pull_request: { number: 7, draft: true, head: { sha: SHA } },
    });
    await runCiRun({ ...h.opts, dryRun: true, environment: 'staging', targetUrl: PREVIEW }, deps);
    expect(h.calls.filter(c => c.method !== 'GET')).toEqual([]);
    expect(h.stderr.some(s => s.startsWith('::notice') && s.includes('draft'))).toBe(true);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned output fixture under this test's mkdtemp directory, not the host GITHUB_OUTPUT.
    expect(existsSync(h.deps.env.GITHUB_OUTPUT)).toBe(false);
  });

  it('deployment_status: finds the PR by commit with GITHUB_TOKEN; none → notice, nothing to gate', async () => {
    const found = nativeHarness({
      pulls: [{ number: 7, state: 'open', draft: false, head: { sha: SHA, ref: 'feat/y' } }],
    });
    await runCiRun(
      { ...found.opts, environment: 'staging', targetUrl: PREVIEW },
      githubEnv(
        found,
        'deployment_status',
        { deployment: { sha: SHA, ref: 'feat/y' } },
        {
          GITHUB_TOKEN: 'ghs_x',
        },
      ),
    );
    expect(
      found.calls.some(c => c.path === `github:/repos/acme/storefront/commits/${SHA}/pulls`),
    ).toBe(true);
    expect(found.dispatches()[0]!.body).toMatchObject({
      previewName: 'github-pr-7',
      githubTrigger: { prNumber: 7, commitSha: SHA, branchName: 'feat/y' },
    });

    const none = nativeHarness({ pulls: [] });
    await runCiRun(
      { ...none.opts, environment: 'staging', targetUrl: PREVIEW },
      githubEnv(none, 'deployment_status', { deployment: { sha: SHA } }, { GITHUB_TOKEN: 'ghs_x' }),
    );
    expect(none.dispatches()).toEqual([]);
    expect(none.stderr.some(s => s.startsWith('::notice') && s.includes('nothing to gate'))).toBe(
      true,
    );
    expect(none.outputs()).toBe(
      'total=0\npassed=0\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
    );
  });

  it('the strict project route establishes admission support without an invented echo field', async () => {
    const h = nativeHarness({ echo: false });
    await runCiRun(h.opts, h.deps);
    expect(h.dispatches()[0]!.body).toMatchObject({ admission: 'all' });
    expect(h.summary()).toMatchObject({ total: 1, passed: 1 });
  });

  it('an unknown --env is refused before anything dispatches, even with --allow-empty', async () => {
    const h = nativeHarness();
    await expect(
      runCiRun({ ...h.opts, environment: 'stagng', allowEmpty: true }, h.deps),
    ).rejects.toMatchObject({
      exitCode: 5,
      details: expect.objectContaining({
        field: 'env',
        reason: expect.stringContaining('available: default, pr-42, staging'),
      }),
    });
    expect(h.dispatches()).toEqual([]);
  });

  it('an environment list that cannot be read fails closed with that error, before any dispatch', async () => {
    // A bad key is the key's error, not a run that goes on to charge.
    const unauth = nativeHarness({
      envList: { status: 401, code: 'AUTH_INVALID' },
    });
    await expect(
      runCiRun({ ...unauth.opts, environment: 'staging' }, unauth.deps),
    ).rejects.toMatchObject({ exitCode: 3, code: 'AUTH_INVALID' });
    expect(unauth.dispatches()).toEqual([]);

    // A backend that is down is exit 10, after the client's own bounded retries.
    const down = nativeHarness({
      envList: { status: 503, code: 'UNAVAILABLE' },
    });
    await expect(
      onFakeTimers(() => runCiRun({ ...down.opts, environment: 'staging' }, down.deps)),
    ).rejects.toMatchObject({ exitCode: 10, code: 'UNAVAILABLE' });
    expect(down.dispatches()).toEqual([]);
  });

  it('an older backend without the environment route leaves --env to the batch', async () => {
    // Every project has an environment list now, so an UNSUPPORTED answer is
    // an ordinary error (exit 7) that dispatches nothing.
    const unsupported = nativeHarness({
      envList: { status: 501, code: 'UNSUPPORTED' },
    });
    await expect(
      runCiRun({ ...unsupported.opts, environment: 'staging' }, unsupported.deps),
    ).rejects.toMatchObject({ exitCode: 7, code: 'UNSUPPORTED' });
    expect(unsupported.dispatches()).toEqual([]);

    // An older backend without the route at all answers 404 for it.
    const old = nativeHarness({ envList: { status: 404, code: 'NOT_FOUND' } });
    await runCiRun({ ...old.opts, environment: 'staging' }, old.deps);
    expect(old.dispatches()[0]!.body).toMatchObject({ environment: 'staging' });
  });

  it('an interrupt during the environment read propagates as the signal, dispatching nothing', async () => {
    const h = nativeHarness({ envList: 'interrupt' });
    await expect(runCiRun({ ...h.opts, environment: 'staging' }, h.deps)).rejects.toMatchObject({
      exitCode: 143,
      code: 'INTERRUPTED',
    });
    expect(h.dispatches()).toEqual([]);
  });

  it('a project request refusal cannot be made green by --allow-empty', async () => {
    const h = nativeHarness({
      environments: ['default', 'nope'],
      batchRefusal: {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { field: 'environment', reason: 'unknown environment' },
      },
    });
    await expect(
      runCiRun({ ...h.opts, environment: 'nope', allowEmpty: true }, h.deps),
    ).rejects.toMatchObject({ exitCode: 5 });
    expect(h.dispatches()).toHaveLength(1);
    expect(JSON.parse(h.stdout.join(''))).toMatchObject({ runs: [], results: [] });
    expect(JSON.parse(h.stdout.join(''))).not.toHaveProperty('partial');
  });

  it('refuses an empty --target-url before any request', async () => {
    const h = nativeHarness();
    await expect(runCiRun({ ...h.opts, targetUrl: '   ' }, h.deps)).rejects.toMatchObject({
      exitCode: 5,
    });
    expect(h.deps.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a preview behind Vercel Deployment Protection before dispatching', async () => {
    const h = nativeHarness();
    // A literal IP skips the probe's DNS step. The redirect is what a
    // protected preview answers a visitor with no Vercel session.
    const protectedPreview = 'http://203.0.113.10';
    const original = h.deps.fetchImpl.getMockImplementation()!;
    h.deps.fetchImpl.mockImplementation(async (input, init) => {
      if (String(input) === protectedPreview) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://vercel.com/sso-api?url=preview&nonce=1' },
        });
      }
      return original(input, init);
    });
    // The real probe, answered by the harness fetch above.
    await expect(
      runCiRun(
        { ...h.opts, targetUrl: protectedPreview },
        { ...h.deps, targetUrlProbeDeps: undefined },
      ),
    ).rejects.toMatchObject({ exitCode: 5, details: { reason: 'target-protected' } });
    expect(h.dispatches()).toEqual([]);
  });

  it('wires --target-url through Commander', async () => {
    const h = nativeHarness();
    const program = new Command().addCommand(createCiCommand(h.deps));
    await program.parseAsync([
      'node',
      'testsprite',
      'ci',
      'run',
      '--project',
      'project-1',
      '--env',
      'staging',
      '--target-url',
      PREVIEW,
      '--summary-file',
      h.opts.summaryFile!,
    ]);
    expect(h.dispatches()[0]!.body).toMatchObject({
      environment: 'staging',
      targetUrl: PREVIEW,
      admission: 'all',
    });
  });
});

describe('ci run — execution report (the GitHub App comment content)', () => {
  it('fills the job summary with the server markdown and hands the report to later steps', async () => {
    const h = nativeHarness({
      ...{
        report: () => executionReport('exec-1'),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    h.deps.env = { ...h.deps.env, RUNNER_TEMP: h.dir };
    await runCiRun(h.opts, h.deps);
    // The job summary IS the App's markdown, not the local table.
    expect(h.job()).toBe(executionReport('exec-1').markdown);
    expect(h.job()).not.toContain('TestSprite results');
    // The structured report rides the summary into --summary-file and --output json alike,
    // naming the launch it describes `runId`.
    expect(h.summary().executionReport).toMatchObject({ runId: 'exec-1', allPassed: true });
    expect(h.json().summary).toEqual(h.summary());
    // Step outputs: counters first, then the two report files.
    const outputs = h.outputs();
    expect(outputs).toContain(
      'total=1\npassed=1\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
    );
    const jsonPath = /^execution-report-file=(.+)$/m.exec(outputs)?.[1];
    const mdPath = /^execution-report-markdown-file=(.+)$/m.exec(outputs)?.[1];
    expect(jsonPath).toBe(join(h.dir, 'testsprite-execution-report-exec-1.json'));
    expect(mdPath).toBe(join(h.dir, 'testsprite-execution-report-exec-1.md'));
    const { runId, ...report } = executionReport('exec-1').report;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned files under this test's mkdtemp RUNNER_TEMP.
    expect(JSON.parse(readFileSync(jsonPath!, 'utf8'))).toEqual({ ...report, runId });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned files under this test's mkdtemp RUNNER_TEMP.
    expect(readFileSync(mdPath!, 'utf8')).toBe(executionReport('exec-1').markdown);
    expect(h.calls.filter(c => c.path === '/tests/executions/exec-1/report')).toHaveLength(1);
  });

  it('polls while the report is being built, honoring retryAfterSeconds', async () => {
    const h = nativeHarness({
      ...{
        report: n => (n < 2 ? { ready: false, retryAfterSeconds: 2 } : executionReport('exec-1')),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun(h.opts, h.deps);
    expect(h.calls.filter(c => c.path === '/tests/executions/exec-1/report')).toHaveLength(3);
    expect(h.job()).toBe(executionReport('exec-1').markdown);
  });

  it('falls back to the local table when the report is not ready within --execution-report-timeout', async () => {
    const h = nativeHarness({
      ...{
        report: () => ({ ready: false, retryAfterSeconds: 5 }),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun({ ...h.opts, executionReportTimeoutSeconds: 12 }, h.deps);
    // 12s budget, 5s between polls: polls at 0, 5, 10 — then the budget is gone.
    expect(h.calls.filter(c => c.path === '/tests/executions/exec-1/report')).toHaveLength(3);
    expect(h.job()).toContain('| Checkout | passed | run-a |');
    expect(h.summary().executionReport).toBeUndefined();
    expect(h.outputs()).not.toContain('execution-report-file=');
    expect(h.stderr.some(s => s.includes('execution report not ready within 12s'))).toBe(true);
  });

  it('an older backend (404 on the report) keeps the local table and the exit code', async () => {
    const h = nativeHarness({
      ...{
        report: () =>
          new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Cannot GET' } }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun(h.opts, h.deps);
    expect(h.job()).toContain('TestSprite results');
    expect(h.summary().executionReport).toBeUndefined();
    expect(h.stderr.some(s => s.includes('execution report unavailable'))).toBe(true);
  });

  it('a report failure never hides a failing gate', async () => {
    const h = nativeHarness({
      ...{
        report: () => {
          throw new Error('boom');
        },
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'FAILED',
          }),
        ],
      ),
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 1 });
    expect(h.json().summary.failed).toBe(1);
  });

  it('rejects a missing execution identity before attempting any report', async () => {
    const h = nativeHarness({
      launch: { ...projectRun(), runId: undefined } as unknown as ProjectRunResponse,
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(h.calls.some(c => c.path.includes('/report'))).toBe(false);
  });

  it('a verdict the report does not carry is stated above it and its rows appended', async () => {
    // The run failed in the CLI's own poll, but the server's report (built
    // from the execution) says all passed — a red check must not get a green
    // summary.
    const h = nativeHarness({
      ...{
        report: () => executionReport('exec-1'),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'FAILED',
          }),
        ],
      ),
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 1 });
    const job = h.job();
    expect(
      job.startsWith(
        '> [!WARNING]\n> **CI gate: 0 of 1 passed, 1 failed, 0 skipped, 0 timed out.**',
      ),
    ).toBe(true);
    expect(job).toContain(executionReport('exec-1').markdown.trim());
    // run-a IS in the report (as PASSED), so no appendix row for it — the banner alone flags the disagreement.
    expect(job).not.toContain('### Not reflected in the execution report');
  });

  it('a late integration failure missing from the report is appended under it', async () => {
    const h = nativeHarness({
      report: () => executionReport('exec-1'),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
          resultLine({
            runId: 'exec-1',
            resultId: 'run-b',
            caseKey: 'b',
            title: 'b',
            testStatus: 'FAILED',
            error: 'integration failed',
          }),
        ],
      ),
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 1 });
    expect(h.job()).toContain('### Not reflected in the execution report');
    expect(h.job()).toContain('integration failed');
    expect(h.summary()).toMatchObject({ total: 2, failed: 1 });
  });

  it('a test that timed out means the run is not finished: no report is read', async () => {
    const h = nativeHarness({
      ...{
        report: () => executionReport('exec-1'),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'running', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'RUNNING',
          }),
        ],
      ),
    });
    await expect(runCiRun({ ...h.opts, timeoutSeconds: 2 }, h.deps)).rejects.toMatchObject({
      exitCode: 7,
    });
    expect(h.calls.some(c => c.path.includes('/report'))).toBe(false);
    expect(h.stderr).toContain(
      '[ci run] a test timed out, so the run is not finished; the job summary uses the local results table',
    );
    expect(h.outputs()).toContain('timedOut=1\n');
  });

  it('an interrupt during the report request falls back — the finished batch still gets its summary and outputs, then the signal exits', async () => {
    const h = nativeHarness({
      ...{
        report: () => {
          throw new InterruptError('SIGINT');
        },
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    // The signal's exit code wins over the gate's 0, but only after the
    // summary and outputs are written.
    await expect(runCiRun(h.opts, h.deps)).rejects.toBeInstanceOf(InterruptError);
    expect(
      h.stderr.some(s => s.includes('interrupted while waiting for the execution report')),
    ).toBe(true);
    expect(h.json()).not.toHaveProperty('partial');
    expect(h.stderr.join('\n')).not.toContain('still executing on the server');
    expect(h.job()).toContain('TestSprite results');
    expect(h.outputs()).toContain('passed=1\n');
  });

  it('an interrupt during the retry sleep is graceful: the scope is armed, the summary and outputs land, then the signal exits', async () => {
    // Every run poll has disarmed by the time the report is read, so without
    // an armed scope the signal handler's disarmed path would exit at once.
    const shutdown = new ShutdownController();
    const armedDuringSleep: boolean[] = [];
    const h = nativeHarness({
      ...{
        report: () => ({ ready: false, retryAfterSeconds: 2 }),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    const deps = {
      ...h.deps,
      shutdown,
      sleep: async (ms: number) => {
        armedDuringSleep.push(shutdown.isArmed);
        shutdown.interrupt('SIGTERM');
        await h.deps.sleep(ms);
      },
    };
    await expect(runCiRun(h.opts, deps)).rejects.toMatchObject({ signal: 'SIGTERM' });
    expect(armedDuringSleep).toEqual([true]);
    expect(h.calls.filter(c => c.path.includes('/report'))).toHaveLength(1);
    expect(
      h.stderr.some(s => s.includes('interrupted while waiting for the execution report')),
    ).toBe(true);
    expect(h.job()).toContain('TestSprite results');
    expect(h.outputs()).toContain('passed=1\n');
    expect(shutdown.isArmed).toBe(false);
  });

  it('a red run whose failure the report also shows is byte for byte the App comment', async () => {
    const red = executionReport('exec-1');
    red.report.stats = { passed: 0, failed: 1, blocked: 0, total: 1 };
    red.report.allPassed = false;
    red.report.tests[0]!.status = 'FAILED';
    red.markdown = '> [!CAUTION]\n> ### 1 of 1 failed\n';
    const h = nativeHarness({
      ...{
        report: () => red,
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'FAILED',
          }),
        ],
      ),
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 1 });
    expect(h.job()).toBe(red.markdown);
  });

  it('does not present one execution report as the report for joined work in another execution', async () => {
    const h = nativeHarness({
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        held: [{ testId: 'b', runId: 'exec-2', resultId: 'run-b' }],
      }),
      runRead: () =>
        new Response(
          JSON.stringify(
            resultCard({
              resultId: 'run-b',
              runId: 'exec-2',
              projectId: 'project-1',
              environment: { id: 'env-0', name: 'default' },
            }),
          ),
          { headers: { 'content-type': 'application/json' } },
        ),
      listingRead: runId =>
        new Response(
          JSON.stringify(
            runListing({ runId, projectId: 'project-1', status: 'finished', cancelled: false }, [
              resultLine({
                runId,
                resultId: runId === 'exec-1' ? 'run-a' : 'run-b',
                caseKey: runId === 'exec-1' ? 'a' : 'b',
                testStatus: 'PASSED',
              }),
            ]),
          ),
          { headers: { 'content-type': 'application/json' } },
        ),
      report: () => executionReport('exec-1'),
    });
    await runCiRun(h.opts, h.deps);
    expect(h.calls.some(c => c.path.includes('/report'))).toBe(false);
    expect(h.summary()).toMatchObject({ total: 2, passed: 2 });
  });

  it("a report for another run is not this batch's", async () => {
    const h = nativeHarness({
      ...{
        report: () => executionReport('exec-2'),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun(h.opts, h.deps);
    expect(h.stderr).toContain(
      '[ci run] execution report names run exec-2, not exec-1; the job summary uses the local results table',
    );
    expect(h.job()).toContain('TestSprite results');
    expect(h.summary().executionReport).toBeUndefined();
  });

  it('--no-execution-report: nothing is read, the job summary is the local table', async () => {
    const h = nativeHarness({
      ...{
        report: () => executionReport('exec-1'),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun({ ...h.opts, executionReport: false }, h.deps);
    expect(h.calls.some(c => c.path.includes('/report'))).toBe(false);
    expect(h.job()).toContain('TestSprite results');
    expect(h.outputs()).not.toContain('execution-report-file=');
  });

  it('the report files are written owner-only (0600)', async () => {
    const h = nativeHarness({
      ...{
        report: () => executionReport('exec-1'),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    h.deps.env = { ...h.deps.env, RUNNER_TEMP: h.dir };
    await runCiRun(h.opts, h.deps);
    const mdPath = /^execution-report-markdown-file=(.+)$/m.exec(h.outputs())?.[1];
    if (process.platform !== 'win32') {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned file under this test's mkdtemp RUNNER_TEMP.
      expect(statSync(mdPath!).mode & 0o777).toBe(0o600);
    }
  });

  it('commander: --no-execution-report reaches the run as executionReport: false', async () => {
    const h = nativeHarness({
      ...{
        report: () => executionReport('exec-1'),
      },
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    const program = new Command().addCommand(createCiCommand(h.deps));
    await program.parseAsync([
      'node',
      'testsprite',
      'ci',
      'run',
      '--project',
      'project-1',
      '--no-execution-report',
      '--summary-file',
      h.opts.summaryFile!,
    ]);
    expect(h.calls.some(c => c.path.includes('/report'))).toBe(false);
  });

  it('commander: --execution-report-timeout is validated like --timeout', async () => {
    const h = nativeHarness();
    const program = new Command().addCommand(createCiCommand(h.deps));
    await expect(
      program.parseAsync([
        'node',
        'testsprite',
        'ci',
        'run',
        '--project',
        'project-1',
        '--execution-report-timeout',
        '0',
      ]),
    ).rejects.toMatchObject({ exitCode: 5 });
    expect(h.dispatches()).toHaveLength(0);
  });
});

// ── telemetry facts ──────────────────────────────────────────────────────────

// Wire names in the fixtures: `runId` is one test's result (`run-<test>`) and
// `executionId` the launch. Everything `ci run` prints or writes calls them
// `resultId` and `runId`.
describe('ci run — the launch is runId and each test has a resultId', () => {
  const twoTests = () => ({
    launch: projectRun({ runId: 'exec-1', projectId: 'project-1', total: 2 }),
    listing: runListing(
      { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
      [
        resultLine({ runId: 'exec-1', resultId: 'run-a', caseKey: 'a', testStatus: 'PASSED' }),
        resultLine({ runId: 'exec-1', resultId: 'run-b', caseKey: 'b', testStatus: 'PASSED' }),
      ],
    ),
  });
  it('prints native launch receipts and native result rows without an accepted envelope', async () => {
    const h = nativeHarness({ ...twoTests(), report: () => executionReport('exec-1') });
    await runCiRun(h.opts, h.deps);
    const printed = h.json();
    expect(printed).toMatchObject({
      runs: [{ runId: 'exec-1', total: 2, status: 'finished', cancelled: false }],
      results: [
        { resultId: 'run-a', runId: 'exec-1' },
        { resultId: 'run-b', runId: 'exec-1' },
      ],
    });
    expect(printed).not.toHaveProperty('accepted');
    expect(printed.summary.executionReport?.runId).toBe('exec-1');
    expect(h.stdout.join('')).not.toContain('executionId');
  });
  it('lists one summary row per test and keeps execution receipts separate', async () => {
    const h = nativeHarness(twoTests());
    await runCiRun(h.opts, h.deps);
    expect(h.summary().results.map(row => [row.testId, row.resultId, row.runId])).toEqual([
      ['a', 'run-a', 'exec-1'],
      ['b', 'run-b', 'exec-1'],
    ]);
    expect(h.summary()).not.toHaveProperty('runs');
  });
  it('writes exactly the stdout summary to --summary-file', async () => {
    const h = nativeHarness({ ...twoTests(), report: () => executionReport('exec-1') });
    await runCiRun(h.opts, h.deps);
    expect(h.summary()).toEqual(h.json().summary);
  });
  it('retains native held references and keeps borrowed rows scoped', async () => {
    const held = { testId: 'busy', runId: 'exec-other', resultId: 'run-other' };
    const h = nativeHarness({
      launch: projectRun({ runId: 'exec-1', projectId: 'project-1', held: [held] }),
      runRead: () =>
        new Response(
          JSON.stringify(
            resultCard({
              runId: held.runId,
              resultId: held.resultId,
              testId: held.testId,
              projectId: 'project-1',
              environment: { id: 'env-0', name: 'default' },
            }),
          ),
          { headers: { 'content-type': 'application/json' } },
        ),
      listingRead: runId =>
        new Response(
          JSON.stringify(
            runListing({ runId, projectId: 'project-1', status: 'finished', cancelled: false }, [
              resultLine({
                runId,
                resultId: runId === 'exec-1' ? 'run-a' : held.resultId,
                caseKey: runId === 'exec-1' ? 'a' : held.testId,
                testStatus: 'PASSED',
              }),
            ]),
          ),
          { headers: { 'content-type': 'application/json' } },
        ),
    });
    await runCiRun(h.opts, h.deps);
    expect(h.json()).toMatchObject({
      runs: [{ held: [held] }, { runId: 'exec-other', joined: true }],
      joinedRuns: [{ runId: 'exec-other', resultIds: ['run-other'] }],
    });
    expect(h.summary().results).toContainEqual(
      expect.objectContaining({ testId: 'busy', resultId: 'run-other', runId: 'exec-other' }),
    );
  });
  it('names the execution and result IDs in the local job summary', async () => {
    const h = nativeHarness(twoTests());
    await runCiRun(h.opts, h.deps);
    expect(h.job()).toContain('\nRun `exec-1`\n');
    expect(h.job()).toContain('| Test | Status | Result |');
    expect(h.job()).toContain('run-a');
  });
  it('reconciles an unreported late failure with the report using native result IDs', async () => {
    const data = twoTests();
    data.listing.results[1] = resultLine({
      runId: 'exec-1',
      resultId: 'run-b',
      caseKey: 'b',
      title: 'b',
      testStatus: 'FAILED',
      error: 'integration failed',
    });
    const h = nativeHarness({ ...data, report: () => executionReport('exec-1') });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 1 });
    expect(h.job()).toContain("The report below is the server's view of run `exec-1`");
    expect(h.job()).toContain('| Test | Status | Detail | Result |');
    expect(h.job()).toContain('run-b');
  });
  it('refuses an older launch envelope without manufacturing native IDs', async () => {
    const h = nativeHarness({
      launch: { resultId: 'old-result', accepted: [] } as unknown as ProjectRunResponse,
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(h.calls.some(row => row.path === '/results')).toBe(false);
    expect(h.json()).toMatchObject({ runs: [], results: [] });
    expect(h.json()).not.toHaveProperty('partial');
  });
  it('retains an empty execution receipt while --allow-empty controls the zero-result gate', async () => {
    const h = nativeHarness({
      launch: projectRun({ runId: 'exec-1', projectId: 'project-1', total: 0 }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [],
      ),
    });
    await runCiRun({ ...h.opts, allowEmpty: true }, h.deps);
    expect(h.json()).toMatchObject({
      runs: [{ runId: 'exec-1', total: 0 }],
      results: [],
      summary: { total: 0 },
    });
  });
});

describe('ci run telemetry facts', () => {
  const EXECUTION = '7ceab81a-a20a-4141-aa89-f6886bdbb11c';
  beforeEach(() => {
    takeTelemetryExtras();
  });
  afterEach(() => {
    takeTelemetryExtras();
  });

  it('a gated run names its outcome, the execution (a UUID) and that the report arrived', async () => {
    const h = nativeHarness({
      ...{
        report: () => executionReport(EXECUTION),
      },
      launch: projectRun({
        runId: EXECUTION,
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: EXECUTION, projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: EXECUTION,
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun(h.opts, h.deps);
    expect(takeTelemetryExtras()).toMatchObject({
      ciRunOutcome: 'gated',
      executionId: EXECUTION,
      reportReady: true,
      accepted: 1,
      passed: 1,
    });
  });

  it('a gated run on a backend without the report route: reportReady:false, and a non-UUID id is dropped', async () => {
    const h = nativeHarness({
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: 'exec-1',
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    await runCiRun(h.opts, h.deps);
    const facts = takeTelemetryExtras();
    expect(facts).toMatchObject({ ciRunOutcome: 'gated', reportReady: false });
    expect(facts.executionId).toBeUndefined();
  });

  it('a red gate is still `gated` — the exit code is the verdict, the outcome says the gate ran', async () => {
    const h = nativeHarness({
      launch: projectRun({
        runId: EXECUTION,
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: EXECUTION, projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: EXECUTION,
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'FAILED',
          }),
        ],
      ),
    });
    await expect(runCiRun(h.opts, h.deps)).rejects.toMatchObject({ exitCode: 1 });
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'gated', executionId: EXECUTION });
  });

  it('a draft pull request is skipped_draft; a deployment with no pull request is skipped_no_pr', async () => {
    const draft = nativeHarness();
    await runCiRun(
      { ...draft.opts, environment: 'staging', targetUrl: PREVIEW },
      githubEnv(draft, 'pull_request', {
        pull_request: { number: 7, draft: true, head: { sha: SHA } },
      }),
    );
    expect(takeTelemetryExtras()).toEqual({ ciRunOutcome: 'skipped_draft' });

    const none = nativeHarness({ pulls: [] });
    await runCiRun(
      { ...none.opts, environment: 'staging', targetUrl: PREVIEW },
      githubEnv(none, 'deployment_status', { deployment: { sha: SHA } }, { GITHUB_TOKEN: 'ghs_x' }),
    );
    expect(takeTelemetryExtras()).toEqual({ ciRunOutcome: 'skipped_no_pr' });
  });

  it('an unknown --env is refused_env; a backend without the CI contract is refused_admission', async () => {
    const env = nativeHarness();
    await expect(runCiRun({ ...env.opts, environment: 'stagng' }, env.deps)).rejects.toMatchObject({
      exitCode: 5,
    });
    expect(takeTelemetryExtras()).toEqual({ ciRunOutcome: 'refused_env' });

    const old = nativeHarness({ echo: false });
    await expect(runCiRun({ ...old.opts, targetUrl: PREVIEW }, old.deps)).rejects.toMatchObject({
      exitCode: 7,
    });
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'refused_admission' });
  });

  it.each([
    [400, 'VALIDATION_ERROR', { reason: 'preview-name-taken' }, 'refused_preview_name'],
    [400, 'VALIDATION_ERROR', { reason: 'private-or-local' }, 'refused_loopback'],
    [400, 'VALIDATION_ERROR', { reason: 'frontend-auth-target-origin-mismatch' }, 'refused_other'],
    [402, 'INSUFFICIENT_CREDITS', {}, 'refused_billing'],
    [403, 'FEATURE_GATED', {}, 'refused_billing'],
    [429, 'RATE_LIMITED', {}, 'refused_other'],
    [401, 'AUTH_ERROR', {}, 'refused_other'],
  ] as const)('a whole-batch refusal %i %s %j is %s', async (status, code, details, outcome) => {
    const h = nativeHarness({ batchRefusal: { status, code, details } });
    // (a 401's code is normalised by the client; the outcome is what matters here)
    await expect(onFakeTimers(() => runCiRun(h.opts, h.deps))).rejects.toMatchObject({
      httpStatus: status,
    });
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: outcome });
  });

  it('a refusal at the environment pre-check gets the same mapping (402 → refused_billing)', async () => {
    const h = nativeHarness({
      envList: { status: 402, code: 'INSUFFICIENT_CREDITS' },
    });
    await expect(runCiRun({ ...h.opts, environment: 'staging' }, h.deps)).rejects.toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
    });
    expect(takeTelemetryExtras()).toEqual({ ciRunOutcome: 'refused_billing' });
  });

  it('a gate cancelled mid-wait keeps `gated` and its execution id on the abort event', async () => {
    // Recorded right after the dispatch is confirmed, so a re-push cancel, a
    // manual cancel or the runner timeout still reports which execution keeps
    // running. No reportReady: the wait never finished.
    const shutdown = new ShutdownController();
    const h = nativeHarness({
      ...{
        // The signal lands while the first poll is in flight (the long-poll has
        // no sleep to hook), so the wait is interrupted, not timed out.
        listingRead: runId => {
          shutdown.interrupt('SIGTERM');
          return new Response(
            JSON.stringify(
              runListing(
                { runId, projectId: 'project-1', status: 'running', cancelled: false },
                [],
              ),
            ),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        },
      },
      launch: projectRun({
        runId: EXECUTION,
        projectId: 'project-1',
        total: 1,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: EXECUTION, projectId: 'project-1', status: 'finished', cancelled: false },
        [
          resultLine({
            runId: EXECUTION,
            resultId: 'run-a',
            caseKey: 'a',
            title: 'Checkout',
            testStatus: 'PASSED',
          }),
        ],
      ),
    });
    const deps = { ...h.deps, shutdown };
    await expect(runCiRun(h.opts, deps)).rejects.toBeInstanceOf(InterruptError);
    const facts = takeTelemetryExtras();
    expect(facts).toMatchObject({ ciRunOutcome: 'gated', executionId: EXECUTION });
    expect(facts.reportReady).toBeUndefined();
  });

  it('a batch that selected nothing is `empty`, green or not', async () => {
    const red = nativeHarness({
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 0,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [],
      ),
    });
    await expect(runCiRun(red.opts, red.deps)).rejects.toMatchObject({ exitCode: 5 });
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'empty' });

    const green = nativeHarness({
      launch: projectRun({
        runId: 'exec-1',
        projectId: 'project-1',
        total: 0,
        environment: { id: 'env-0', name: 'default' },
      }),
      listing: runListing(
        { runId: 'exec-1', projectId: 'project-1', status: 'finished', cancelled: false },
        [],
      ),
    });
    await runCiRun({ ...green.opts, allowEmpty: true }, green.deps);
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'empty' });
  });
});

describe('ci run — shape C: --wait-for-status and --target-url-template', () => {
  const TEMPLATE = 'https://storefront-git-{branch-slug}-acme.vercel.app';
  const RENDERED = 'https://storefront-git-feat-login-form-acme.vercel.app';
  const pr = () =>
    ({
      pull_request: { number: 42, draft: false, head: { sha: SHA, ref: 'feat/Login_Form' } },
    }) as const;
  const vercel = (state: string, description = 'Deployment has completed') => ({
    context: 'Vercel',
    state,
    description,
    updated_at: '2026-10-23T21:00:00Z',
  });
  beforeEach(() => {
    takeTelemetryExtras();
  });

  it('renders the template from the pull request and dispatches to it, in github-pr-<N>', async () => {
    const h = nativeHarness();
    const deps = githubEnv(h, 'pull_request', pr());
    await runCiRun({ ...h.opts, environment: 'staging', targetUrlTemplate: TEMPLATE }, deps);
    expect(h.dispatches()[0]!.body).toMatchObject({
      targetUrl: RENDERED,
      previewName: 'github-pr-42',
      githubTrigger: { prNumber: 42, branchName: 'feat/Login_Form' },
    });
    expect(h.stderr.some(s => s.includes(`rendered to ${RENDERED}`))).toBe(true);
    expect(h.summary()).toMatchObject({ total: 1, passed: 1 });
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'gated' });
  });

  it('a {branch} in the host part whose value would change the host is refused before any dispatch', async () => {
    const h = nativeHarness();
    const deps = githubEnv(h, 'pull_request', {
      pull_request: { number: 42, draft: false, head: { sha: SHA, ref: 'attacker.example/x' } },
    });
    await expect(
      runCiRun(
        {
          ...h.opts,
          targetUrlTemplate: 'https://{branch}.preview.example.com',
        },
        deps,
      ),
    ).rejects.toMatchObject({
      exitCode: 5,
      details: {
        field: 'target-url-template',
        reason: 'url_unsafe_host',
        unsafe: '{branch} = "attacker.example/x"',
      },
    });
    expect(h.dispatches()).toEqual([]);
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'refused_url_template' });
    // The slug form of the same branch is what the host part is for.
    const ok = nativeHarness();
    await runCiRun(
      {
        ...ok.opts,
        environment: 'staging',
        targetUrlTemplate: 'https://{branch-slug}.preview.example.com',
      },
      githubEnv(ok, 'pull_request', {
        pull_request: { number: 42, draft: false, head: { sha: SHA, ref: 'attacker.example/x' } },
      }),
    );
    expect(ok.dispatches()[0]!.body).toMatchObject({
      targetUrl: 'https://attacker-example-x.preview.example.com',
    });
  });

  it('a pattern this run cannot fill is refused before any dispatch, naming the placeholder', async () => {
    const h = nativeHarness();
    // A schedule names no pull request, so {pr} has no value.
    const deps = githubEnv(h, 'schedule', {}, { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main' });
    await expect(
      runCiRun({ ...h.opts, targetUrlTemplate: 'https://pr-{pr}.example.com' }, deps),
    ).rejects.toMatchObject({
      exitCode: 5,
      details: { field: 'target-url-template', reason: 'url_unresolved', missing: '{pr}' },
    });
    expect(h.dispatches()).toEqual([]);
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'refused_url_template' });
    // {branch-slug} and {sha} do render on a schedule from what the runner exposes.
    const ok = nativeHarness();
    await runCiRun(
      {
        ...ok.opts,
        targetUrlTemplate: 'https://{branch-slug}-{short-sha}.example.com',
      },
      githubEnv(ok, 'schedule', {}, { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'Release/2026' }),
    );
    expect(ok.dispatches()[0]!.body).toMatchObject({
      targetUrl: `https://release-2026-${SHA.slice(0, 7)}.example.com`,
    });
  });

  it('refuses a malformed pattern, a template next to --target-url, and a dangling --status-timeout, before any request', async () => {
    const h = nativeHarness();
    await expect(
      runCiRun({ ...h.opts, targetUrlTemplate: 'storefront-{pr}.example.com' }, h.deps),
    ).rejects.toMatchObject({ exitCode: 5, details: { field: 'target-url-template' } });
    await expect(
      runCiRun({ ...h.opts, targetUrlTemplate: TEMPLATE, targetUrl: PREVIEW }, h.deps),
    ).rejects.toMatchObject({ exitCode: 5, details: { field: 'target-url-template' } });
    await expect(runCiRun({ ...h.opts, statusTimeoutSeconds: 60 }, h.deps)).rejects.toMatchObject({
      exitCode: 5,
      details: { field: 'status-timeout' },
    });
    await expect(runCiRun({ ...h.opts, waitForStatus: '  ' }, h.deps)).rejects.toMatchObject({
      exitCode: 5,
      details: { field: 'wait-for-status' },
    });
    expect(h.calls).toEqual([]);
  });

  it('waits for the named status on the head commit, reading both APIs each round, then runs', async () => {
    const h = nativeHarness({
      signals: [
        {},
        { statuses: [vercel('pending', 'Deployment has started')] },
        { statuses: [vercel('success')] },
      ],
    });
    const deps = githubEnv(h, 'pull_request', pr(), { GITHUB_TOKEN: 'ghs_x' });
    await runCiRun(
      {
        ...h.opts,
        environment: 'staging',
        waitForStatus: 'Vercel',
        targetUrlTemplate: TEMPLATE,
      },
      deps,
    );
    const github = h.calls.filter(c => c.path.startsWith('github:')).map(c => c.path);
    expect(github).toEqual([
      `github:/repos/acme/storefront/commits/${SHA}/status`,
      `github:/repos/acme/storefront/commits/${SHA}/check-runs`,
      `github:/repos/acme/storefront/commits/${SHA}/status`,
      `github:/repos/acme/storefront/commits/${SHA}/check-runs`,
      `github:/repos/acme/storefront/commits/${SHA}/status`,
      `github:/repos/acme/storefront/commits/${SHA}/check-runs`,
    ]);
    // The reads all happen before the dispatch; nothing is charged while waiting.
    const firstDispatch = h.calls.findIndex(c => /^\/projects\/[^/]+\/runs$/.test(c.path));
    expect(h.calls.slice(0, firstDispatch).filter(c => c.method === 'POST')).toEqual([]);
    expect(h.dispatches()[0]!.body).toMatchObject({
      targetUrl: RENDERED,
      previewName: 'github-pr-42',
    });
    expect(h.stderr.some(s => s.includes('waiting up to 900s for "Vercel"'))).toBe(true);
    expect(h.stderr.some(s => s.includes('"Vercel" succeeded (commit status)'))).toBe(true);
  });

  it('a check run of that name counts the same way (Cloudflare Pages)', async () => {
    const h = nativeHarness({
      signals: [
        { checks: [{ name: 'Cloudflare Pages', status: 'in_progress', conclusion: null }] },
        {
          checks: [
            {
              name: 'Cloudflare Pages',
              status: 'completed',
              conclusion: 'success',
              completed_at: '2026-10-23T21:00:00Z',
            },
          ],
        },
      ],
    });
    await runCiRun(
      { ...h.opts, waitForStatus: 'Cloudflare Pages', targetUrl: PREVIEW },
      githubEnv(h, 'pull_request', pr(), { GITHUB_TOKEN: 'ghs_x' }),
    );
    expect(h.dispatches()).toHaveLength(1);
    expect(h.stderr.some(s => s.includes('"Cloudflare Pages" succeeded (check run)'))).toBe(true);
  });

  it('a failed or ignored build is a skip: notice, one-line job summary, zero outputs, exit 0, nothing dispatched', async () => {
    for (const signal of [
      vercel('failure', 'Deployment has failed'),
      vercel('success', 'Canceled: ignored build step'),
    ]) {
      const h = nativeHarness({ signals: [{ statuses: [signal] }] });
      await runCiRun(
        { ...h.opts, environment: 'staging', waitForStatus: 'Vercel', targetUrlTemplate: TEMPLATE },
        githubEnv(h, 'pull_request', pr(), { GITHUB_TOKEN: 'ghs_x' }),
      );
      expect(h.dispatches()).toEqual([]);
      expect(h.stderr.some(s => s.startsWith('::notice') && s.includes('tests not run'))).toBe(
        true,
      );
      expect(h.outputs()).toBe(
        'total=0\npassed=0\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
      );
      expect(h.job()).toContain('no preview for this commit — tests not run');
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- Harness-owned summary path under this test's mkdtemp directory; no external path input.
      expect(existsSync(h.opts.summaryFile!)).toBe(false);
      expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'skipped_no_preview' });
    }
  });

  it('the skip notice encodes the status description, so it stays one workflow command', async () => {
    const h = nativeHarness({
      signals: [{ statuses: [vercel('failure', 'Build 100% failed\r\n::error::forged')] }],
    });
    await runCiRun(
      { ...h.opts, environment: 'staging', waitForStatus: 'Vercel', targetUrlTemplate: TEMPLATE },
      githubEnv(h, 'pull_request', pr(), { GITHUB_TOKEN: 'ghs_x' }),
    );
    const notices = h.stderr
      .join('\n')
      .split('\n')
      .filter(line => line.startsWith('::'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^::notice title=TestSprite::/);
    expect(notices[0]).toContain('Build 100%25 failed%0D%0A::error::forged');
  });

  it('nothing terminal within --status-timeout is exit 7, naming every check seen on the commit', async () => {
    const h = nativeHarness({
      signals: [
        {
          statuses: [vercel('pending')],
          checks: [{ name: 'TestSprite V3', status: 'completed', conclusion: 'success' }],
        },
      ],
    });
    await expect(
      runCiRun(
        { ...h.opts, waitForStatus: 'Vercle', statusTimeoutSeconds: 12, targetUrl: PREVIEW },
        githubEnv(h, 'pull_request', pr(), { GITHUB_TOKEN: 'ghs_x' }),
      ),
    ).rejects.toMatchObject({
      exitCode: 7,
      details: {
        field: 'wait-for-status',
        reason: 'preview-status-timeout',
        seen: ['TestSprite V3', 'Vercel'],
      },
    });
    expect(h.dispatches()).toEqual([]);
    expect(h.outputs()).toBe(
      'total=0\npassed=0\nfailed=0\nskipped=0\ntimedOut=0\nblocked=0\nfailedOnly=0\n',
    );
    expect(takeTelemetryExtras()).toMatchObject({ ciRunOutcome: 'timeout_preview' });
  });

  it('needs the job token and a commit to watch', async () => {
    const h = nativeHarness();
    await expect(
      runCiRun({ ...h.opts, waitForStatus: 'Vercel' }, githubEnv(h, 'pull_request', pr())),
    ).rejects.toMatchObject({ exitCode: 5, details: { field: 'GITHUB_TOKEN' } });
    const outside = nativeHarness();
    outside.deps.env.GITHUB_ACTIONS = 'false';
    await expect(
      runCiRun(
        { ...outside.opts, waitForStatus: 'Vercel' },
        { ...outside.deps, env: { ...outside.deps.env, GITHUB_TOKEN: 'ghs_x' } },
      ),
    ).rejects.toMatchObject({ exitCode: 5, details: { field: 'wait-for-status' } });
    expect(h.dispatches()).toEqual([]);
    expect(outside.dispatches()).toEqual([]);
  });

  it('a dry run renders the template but polls nothing', async () => {
    const h = nativeHarness();
    await runCiRun(
      { ...h.opts, dryRun: true, waitForStatus: 'Vercel', targetUrlTemplate: TEMPLATE },
      githubEnv(h, 'pull_request', pr(), { GITHUB_TOKEN: 'ghs_x' }),
    );
    expect(h.calls.filter(c => c.path.startsWith('github:'))).toEqual([]);
    expect(h.dispatches()).toEqual([]);
    expect(h.calls.find(c => c.method === 'POST')).toMatchObject({
      path: '/projects/project-1/runs/dry-run',
      body: { targetUrl: RENDERED, admission: 'all' },
    });
    expect(JSON.parse(h.stdout.join('\n'))).toMatchObject({
      dryRun: true,
      projects: [{ targetUrl: RENDERED }],
    });
  });

  it('wires the three flags through Commander', async () => {
    const h = nativeHarness({ signals: [{ statuses: [vercel('success')] }] });
    const deps = githubEnv(h, 'pull_request', pr(), { GITHUB_TOKEN: 'ghs_x' });
    const program = new Command().addCommand(createCiCommand(deps));
    await program.parseAsync([
      'node',
      'testsprite',
      'ci',
      'run',
      '--project',
      'project-1',
      '--env',
      'staging',
      '--wait-for-status',
      'Vercel',
      '--status-timeout',
      '120',
      '--target-url-template',
      TEMPLATE,
      '--summary-file',
      h.opts.summaryFile!,
    ]);
    expect(h.dispatches()[0]!.body).toMatchObject({
      environment: 'staging',
      targetUrl: RENDERED,
      previewName: 'github-pr-42',
      admission: 'all',
    });
    expect(h.stderr.some(s => s.includes('waiting up to 120s'))).toBe(true);
    await expect(
      new Command()
        .addCommand(createCiCommand(deps))
        .parseAsync([
          'node',
          'testsprite',
          'ci',
          'run',
          '--project',
          'project-1',
          '--wait-for-status',
          'Vercel',
          '--status-timeout',
          '0',
        ]),
    ).rejects.toMatchObject({ exitCode: 5, details: { field: 'status-timeout' } });
  });
});
