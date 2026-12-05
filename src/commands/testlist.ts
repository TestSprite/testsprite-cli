import { waitForRun, resolveRunWaitFailure, type RunWaitOutcome } from '../lib/run-wait.js';
import {
  resolveEnvironmentRunTarget,
  readEnvironmentPreflight,
  groupEnvironmentTargets,
  emitEnvironmentDispatchPartial,
  withEnvironmentTunnel,
  type EnvironmentTunnelContext,
  type ResolvedRunTarget,
} from '../lib/environment-tunnel.js';
import { globalShutdown, type ShutdownHandle } from '../lib/interrupt.js';
import type { TunnelClientOptions } from '../vendor/tunnel-client/index.js';
import { TunnelLostError, type TunnelClientHandle } from '../lib/tunnel-session.js';
import { Command } from 'commander';
import {
  makeHttpClient,
  parseRequestTimeoutFlag,
  type CommonOptions as FactoryCommonOptions,
} from '../lib/client-factory.js';
import {
  ApiError,
  CLIError,
  InterruptError,
  RequestTimeoutError,
  localValidationError,
  writeOutcomeUnknown,
} from '../lib/errors.js';
import {
  REQUEST_TIMEOUT_DEFAULT_MS,
  REQUEST_TIMEOUT_MAX_MS,
  type FetchImpl,
  type HttpClient,
} from '../lib/http.js';
import { resolveProfileName } from '../lib/config.js';
import { GLOBAL_OPTS_HINT, Output, resolveOutputMode, type OutputMode } from '../lib/output.js';
import {
  previewRequest,
  renderRunPreview,
  renderTestListDeleteImpact,
  type RunPreview,
  type RunPreviewProject,
  type RunPreviewRefusal,
  type TestListDeleteImpact,
} from '../lib/preview.js';
import { emitCiArtifacts } from '../lib/gh-output.js';
import type { LocalPortProbeDeps } from '../lib/local-target.js';
import { buildRunOutput, listResultReceipt, renderRunResults } from '../lib/run-output.js';
import {
  billingConflictLink,
  describeConflict,
  insufficientCreditsConflictError,
  isAllCreditsRefusal,
  isPausedRefusal,
  pausedConflictError,
  summarizeConflicts,
  type RunConflict,
} from '../lib/conflict-reason.js';
import { recordBatchOutcome } from '../lib/telemetry.js';
import { markRunWaitInterrupt } from '../lib/render-error.js';
import { interruptDetachMessage, launchIds, waitCommand } from '../lib/run-render.js';
import {
  assertJUnitReportOptions,
  buildJUnitReport,
  parseJUnitReportFormat,
  skippedJUnitResultsFromSummary,
  writeJUnitReportFile,
  writeReportOwing,
  assertArtifactPath,
  type JUnitReportFormat,
} from '../lib/junit-report.js';
import { renderTextTable, resolveTextColumns, type TextTableColumn } from '../lib/text-table.js';
import type {
  CliDeleteTestListResponse,
  CliProjectEnvironment,
  CliTestList,
  CliTestListDetail,
  CliTestListListResponse,
  CliTestListRunResponse,
} from '../lib/testlist.types.js';
import { terminalSafeLine, terminalSafeWriter } from '../lib/terminal-text.js';

/** Why a `--case` id the server reports as not found was not dispatched. */
const NOT_A_MEMBER_NOTE = 'not a member of this list (not dispatched)';

export interface TestListDeps {
  shutdown?: ShutdownHandle;
  createTunnelClient?: (options: TunnelClientOptions) => TunnelClientHandle;
  localPortProbeDeps?: LocalPortProbeDeps;
  environmentTunnel?: EnvironmentTunnelContext;
  env?: NodeJS.ProcessEnv;
  credentialsPath?: string;
  fetchImpl?: FetchImpl;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Injectable sleep for the `--wait` poll (tests pass an instant sleep). */
  sleep?: (ms: number) => Promise<void>;
}

type CommonOptions = FactoryCommonOptions;

// ── helpers ──────────────────────────────────────────────────────────────────

function resolveCommonOptions(command: Command, env?: NodeJS.ProcessEnv): CommonOptions {
  const g = command.optsWithGlobals() as Partial<CommonOptions> & { requestTimeout?: string };
  return {
    profile: resolveProfileName(g.profile, env),
    output: resolveOutputMode(g.output),
    endpointUrl: g.endpointUrl,
    debug: g.debug ?? false,
    verbose: g.verbose ?? false,
    requestTimeoutMs: parseRequestTimeoutFlag(g.requestTimeout),
  };
}

function makeClient(opts: CommonOptions, deps: TestListDeps): HttpClient {
  return makeHttpClient(opts, {
    env: deps.env,
    credentialsPath: deps.credentialsPath,
    fetchImpl: deps.fetchImpl,
    stderr: deps.stderr,
  });
}

function makeOutput(mode: OutputMode, deps: TestListDeps): Output {
  return new Output(mode, { stdout: deps.stdout, stderr: deps.stderr });
}

/**
 * Parse a repeatable `--project-env <projectId>:<environmentName>` flag. Splits
 * on the FIRST `:` so an environment name containing `:` still round-trips
 * (project ids are UUIDs and never contain one). Raises a typed
 * VALIDATION_ERROR (exit 5) on a malformed pair.
 */
function parseProjectEnvs(pairs: string[] | undefined): CliProjectEnvironment[] | undefined {
  if (pairs === undefined || pairs.length === 0) return undefined;
  return pairs.map(raw => {
    const idx = raw.indexOf(':');
    if (idx <= 0 || idx === raw.length - 1) {
      throw localValidationError('project-env', 'expected <projectId>:<environmentName>', raw);
    }
    return { projectId: raw.slice(0, idx), environmentName: raw.slice(idx + 1) };
  });
}

const collectRepeatable = (value: string, acc: string[]): string[] => [...acc, value];

// ── run functions (called directly by tests) ─────────────────────────────────

export async function runTestlistList(
  opts: CommonOptions & { columns?: string; noHeader?: boolean },
  deps: TestListDeps = {},
): Promise<CliTestList[]> {
  const out = makeOutput(opts.output, deps);
  if (opts.output === 'text' && opts.columns !== undefined) {
    resolveTextColumns(opts.columns, TESTLIST_COLUMNS); // validate up front (exit 5 on a bad key)
  }
  const client = makeClient(opts, deps);
  const resp = await client.get<CliTestListListResponse>('/testlist');
  printTestLists(out, resp.items, opts);
  return resp.items;
}

export async function runTestlistGet(
  opts: CommonOptions & { listId: string },
  deps: TestListDeps = {},
): Promise<CliTestListDetail> {
  const out = makeOutput(opts.output, deps);
  const client = makeClient(opts, deps);
  const detail = await client.get<CliTestListDetail>(
    `/testlist/${encodeURIComponent(opts.listId)}`,
  );
  printTestListDetail(out, detail);
  return detail;
}

export async function runTestlistCreate(
  opts: CommonOptions & {
    name?: string;
    projectEnv?: string[];
  },
  deps: TestListDeps = {},
): Promise<CliTestListDetail> {
  const out = makeOutput(opts.output, deps);
  if (opts.name === undefined || opts.name.trim() === '') {
    throw localValidationError('name', 'is required');
  }
  const projectEnvironments = parseProjectEnvs(opts.projectEnv);

  const client = makeClient(opts, deps);
  const detail = await client.post<CliTestListDetail>('/testlist', {
    body: { name: opts.name, ...(projectEnvironments ? { projectEnvironments } : {}) },
  });
  printTestListDetail(out, detail);
  return detail;
}

export async function runTestlistUpdate(
  opts: CommonOptions & {
    listId: string;
    name?: string;
    projectEnv?: string[];
    clearProjectEnv?: boolean;
  },
  deps: TestListDeps = {},
): Promise<CliTestListDetail> {
  const out = makeOutput(opts.output, deps);
  const hasProjectEnv = opts.projectEnv !== undefined && opts.projectEnv.length > 0;
  if (opts.clearProjectEnv && hasProjectEnv) {
    throw localValidationError('clear-project-env', 'cannot be combined with --project-env');
  }
  if (opts.name === undefined && !hasProjectEnv && !opts.clearProjectEnv) {
    throw localValidationError('name', 'pass --name, --project-env, or --clear-project-env');
  }
  // `[]` (clear) vs the parsed array vs `undefined` (leave untouched) — the
  // three cases the update contract distinguishes.
  const projectEnvironments = opts.clearProjectEnv ? [] : parseProjectEnvs(opts.projectEnv);

  const client = makeClient(opts, deps);
  const detail = await client.put<CliTestListDetail>(
    `/testlist/${encodeURIComponent(opts.listId)}`,
    {
      body: {
        ...(opts.name !== undefined ? { name: opts.name } : {}),
        ...(projectEnvironments !== undefined ? { projectEnvironments } : {}),
      },
    },
  );
  printTestListDetail(out, detail);
  return detail;
}

export async function runTestlistDelete(
  opts: CommonOptions & { listId: string; confirm?: boolean },
  deps: TestListDeps = {},
): Promise<CliDeleteTestListResponse> {
  const out = makeOutput(opts.output, deps);
  // Destructive: deleting a list also deletes its schedules (and reaps their
  // EventBridge triggers). Require explicit --confirm — matches the CLI's
  // project/test delete convention and prevents accidental CI/shell deletion.
  if (!opts.confirm) {
    throw localValidationError(
      'confirm',
      'required for a destructive delete (deletes the list and its schedules); re-run with --confirm, or use --dry-run to list those schedules first',
      undefined,
      'flag',
    );
  }
  const client = makeClient(opts, deps);
  const resp = await client.delete<CliDeleteTestListResponse>(
    `/testlist/${encodeURIComponent(opts.listId)}`,
  );
  out.print(
    resp,
    data => `Deleted test list ${terminalSafeLine((data as CliDeleteTestListResponse).listId)}`,
  );
  return resp;
}

/**
 * `testlist delete <list-id> --dry-run`: the schedules the delete would remove,
 * read from the server. Nothing is deleted, so it asks for no `--confirm`.
 */
export async function runTestlistDeletePreview(
  opts: CommonOptions & { listId: string },
  deps: TestListDeps = {},
): Promise<TestListDeleteImpact> {
  const impact = await previewRequest('testlist delete', () =>
    makeClient(opts, deps).get<TestListDeleteImpact>(
      `/testlist/${encodeURIComponent(opts.listId)}/delete-impact`,
    ),
  );
  makeOutput(opts.output, deps).print({ dryRun: true, ...impact }, () =>
    renderTestListDeleteImpact(impact),
  );
  return impact;
}

async function mutateCases(
  verb: 'add' | 'remove',
  opts: CommonOptions & { listId: string; testIds: string[] },
  deps: TestListDeps,
): Promise<CliTestListDetail> {
  const out = makeOutput(opts.output, deps);
  if (opts.testIds.length === 0) {
    throw localValidationError('test-id', 'at least one test id is required', undefined, 'field');
  }
  const path =
    verb === 'add'
      ? `/testlist/${encodeURIComponent(opts.listId)}/cases`
      : `/testlist/${encodeURIComponent(opts.listId)}/cases/delete`;

  const client = makeClient(opts, deps);
  const detail = await client.post<CliTestListDetail>(path, {
    body: { testIds: opts.testIds },
  });
  printTestListDetail(out, detail);
  return detail;
}

export const runTestlistAdd = (
  opts: CommonOptions & { listId: string; testIds: string[] },
  deps: TestListDeps = {},
) => mutateCases('add', opts, deps);

export const runTestlistRemove = (
  opts: CommonOptions & { listId: string; testIds: string[] },
  deps: TestListDeps = {},
) => mutateCases('remove', opts, deps);

// ── run ────────────────────────────────────────────────────────────────────

const MAX_TESTLIST_RUN_CONCURRENCY = 50;
const DEFAULT_TESTLIST_RUN_CONCURRENCY = 10;
const DEFAULT_TESTLIST_RUN_TIMEOUT_SECONDS = 600;
const WAIT_REQUEST_TIMEOUT_CUSHION_MS = 5_000;

/**
 * Under `--wait`, raise the per-request HTTP timeout to cover `--timeout` so a
 * slow trigger / long-poll on a large list isn't cut short by the default 120s
 * request deadline and mis-reported as a member timeout. Mirrors
 * `run`'s `resolveWaitRequestTimeoutMs` (reimplemented locally to keep this
 * file off the `test.ts` module — see the security-lint note on `run`).
 */
export function waitRequestTimeoutMs(opts: {
  wait?: boolean;
  timeoutSeconds?: number;
  requestTimeoutMs?: number;
}): number | undefined {
  if (opts.wait !== true || opts.timeoutSeconds === undefined) return opts.requestTimeoutMs;
  const base = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_DEFAULT_MS;
  const cover = Math.min(
    opts.timeoutSeconds * 1000 + WAIT_REQUEST_TIMEOUT_CUSHION_MS,
    REQUEST_TIMEOUT_MAX_MS,
  );
  return Math.max(base, cover);
}

/** Parse `--timeout <s>` (1–3600, default 600). Mirrors `run`'s bounds. */
function parseTestlistTimeoutFlag(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_TESTLIST_RUN_TIMEOUT_SECONDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 3600) {
    throw localValidationError('timeout', 'must be an integer between 1 and 3600', raw);
  }
  return n;
}

/** Parse `--max-concurrency <n>` (≥1, default 10). Upper bound is enforced in `runTestlistRun`. */
function parseTestlistConcurrencyFlag(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_TESTLIST_RUN_CONCURRENCY;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw localValidationError('max-concurrency', 'must be a positive integer', raw);
  }
  return n;
}

export interface RunTestlistRunOptions extends CommonOptions {
  /** Report what the list run would start, and start nothing. */
  dryRun?: boolean;
  noWait?: boolean;
  concurrencyIsDefault?: boolean;
  listId: string;
  /** --case (repeatable): run only this subset of the list's cases (== test ids). */
  cases?: string[];
  /** --wait: block until every dispatched run is terminal or --timeout. */
  wait: boolean;
  /** Shared poll deadline in seconds. */
  timeoutSeconds: number;
  /** --max-concurrency: server dispatch limit per project execution. */
  maxConcurrency: number;
  report?: JUnitReportFormat;
  reportFile?: string;
  reportSuiteName?: string;
  /** --gh-output: force the GitHub-native output layer (::error:: + job summary) even off-Actions. */
  ghOutput?: boolean;
  /** --summary-file: also write the reduced machine summary JSON to this path. */
  summaryFile?: string;
  /** --allow-empty: exit 0 when the list dispatches nothing (default: exit 5). */
  allowEmpty?: boolean;
}

/**
 * A list that started nothing and refused nothing (an empty list, or one whose
 * every case was left out) is exit 5, as on `run --project`: a CI gate that is
 * green on zero tests is worse than no gate. `--allow-empty` keeps exit 0.
 * Checked last, so a rate-deferred (7) or unknown (4) case is reported first.
 */
function assertDispatched(
  resp: CliTestListRunResponse,
  allowEmpty: boolean,
  stderrFn: (line: string) => void,
): void {
  if (resp.accepted.length > 0 || resp.conflicts.length > 0) return;
  const reason =
    resp.reason === 'empty_list'
      ? 'the list is empty'
      : resp.reason === 'no_matching_cases'
        ? 'no test in the list matched'
        : 'the list started no test';
  if (allowEmpty) {
    stderrFn(`[run] 0 tests dispatched (${reason}); --allow-empty set — exiting 0.`);
    return;
  }
  throw new CLIError(
    `No tests were dispatched — ${reason}. A CI gate that passes on zero tests is unsafe; ` +
      'pass --allow-empty to exit 0 intentionally.',
    5,
  );
}

/**
 * Rate-deferred members were never dispatched → the batch is incomplete (exit 7),
 * mirroring `run --project`. The backend applies the same per-key run-rate
 * soft-fold as `POST /tests/batch/run` and returns the overflow here, so a
 * partial dispatch surfaces as a non-zero exit instead of silently passing CI.
 */
function assertNoDeferred(resp: CliTestListRunResponse): void {
  if (resp.deferred.length === 0) return;
  const ids = resp.deferred.map(d => d.testId).join(' ');
  throw new CLIError(
    `Batch run incomplete: ${resp.deferred.length} test(s) rate-deferred (per-key run budget) — retry after ~60s: ${ids}`,
    7,
  );
}

/**
 * A partial `--case` miss (some ids are not members of the list) means the run
 * did not cover everything the operator asked for → exit non-zero (4, NOT_FOUND)
 * so a mistyped/renamed id fails the CI step instead of passing green. Checked
 * AFTER the poll gates, so a genuine failure/timeout on the matched subset is
 * reported first; the ids were already surfaced on stderr the moment they were
 * known. A FULL miss is a 404 upstream and never reaches this command.
 */
function assertNoNotFound(resp: CliTestListRunResponse): void {
  if (!resp.notFound || resp.notFound.length === 0) return;
  throw new CLIError(
    `${resp.notFound.length} test ID(s) not in this list: ${resp.notFound.join(' ')}`,
    4,
  );
}

/**
 * `run --testlist` — dispatch the list's cases (optionally a `--case` subset) and,
 * with `--wait`, poll every returned resultId to a verdict, optionally writing a
 * JUnit XML report (`--report junit`).
 */
function validateTestlistRunOptions(opts: RunTestlistRunOptions): void {
  if (
    !Number.isInteger(opts.maxConcurrency) ||
    opts.maxConcurrency < 1 ||
    opts.maxConcurrency > MAX_TESTLIST_RUN_CONCURRENCY
  ) {
    throw localValidationError(
      'max-concurrency',
      `must be an integer between 1 and ${MAX_TESTLIST_RUN_CONCURRENCY}`,
    );
  }
  // Same report-flag rules as `run` via the shared
  // validator: orphan --report-file / --report-suite-name and --report junit
  // without --wait are refused before anything is dispatched (#569).
  assertJUnitReportOptions({ ...opts, wait: opts.wait === true, batchPath: true });
  // --gh-output / --summary-file reduce a --wait run's per-member results into the
  // CI summary. They require --wait (without it the command returns after dispatch,
  // before any terminal result exists) — reject loudly, same rule as --report junit
  // above and the sibling `run` flags. Gate only the EXPLICIT flags; the
  // GITHUB_ACTIONS auto-enable must stay silent without --wait, same as `run`.
  if (opts.ghOutput === true && !opts.wait) {
    throw localValidationError(
      'gh-output',
      '--gh-output requires --wait (it reduces the terminal run result). Add --wait.',
    );
  }
  if (opts.summaryFile !== undefined && !opts.wait) {
    throw localValidationError(
      'summary-file',
      '--summary-file requires --wait (it reduces the terminal run result). Add --wait.',
    );
  }
  if (opts.report === 'junit' && opts.reportFile !== undefined) {
    assertArtifactPath('report-file', opts.reportFile);
  }
  if (opts.summaryFile !== undefined) assertArtifactPath('summary-file', opts.summaryFile);
}

export async function runTestlistRun(opts: RunTestlistRunOptions, deps: TestListDeps = {}) {
  validateTestlistRunOptions({ ...opts, wait: opts.wait || !opts.noWait });
  if (opts.dryRun) return previewTestlistRun(opts, deps);
  if (deps.environmentTunnel) return runTestlistRunCore(opts, deps);
  let client: HttpClient;
  try {
    client = makeClient(opts, deps);
  } catch (err) {
    validateTestlistRunOptions(opts);
    throw err;
  }
  const stderr = terminalSafeWriter(deps.stderr);
  let list: CliTestListDetail;
  try {
    list = await readEnvironmentPreflight<CliTestListDetail>(
      client,
      `/testlist/${encodeURIComponent(opts.listId)}`,
    );
  } catch (err) {
    if (err instanceof InterruptError) throw err;
    return runTestlistRunCore(opts, deps);
  }
  const targets = new Map<string, ResolvedRunTarget>();
  const backend: Array<{ testId: string; reason: 'backend-test' }> = [];
  const cache = new Map();
  for (const test of list.cases ?? []) {
    if (opts.cases?.length && !opts.cases.includes(test.testId)) continue;
    const environment = list.projectEnvironments?.find(
      row => row.projectId === test.projectId,
    )?.environmentName;
    const target = await resolveEnvironmentRunTarget({
      client,
      testId: test.testId,
      knownTest: test,
      includeBackend: true,
      environment,
      noWait: opts.noWait,
      verbose: opts.verbose || opts.debug,
      stderr,
      cache,
    });
    if (target && test.type === 'backend')
      backend.push({ testId: test.testId, reason: 'backend-test' });
    else if (target) targets.set(test.testId, target);
  }
  if (!targets.size) return runTestlistRunCore(opts, deps);
  const maxConcurrency = tunnelListConcurrency(opts);
  if (backend.length)
    stderr(
      `[advisory] ${backend.length} backend test(s) skipped — tunnel runs frontend tests only.`,
    );
  const cases = (list.cases ?? [])
    .filter(
      test =>
        !backend.some(row => row.testId === test.testId) &&
        (!opts.cases?.length || opts.cases.includes(test.testId)),
    )
    .map(test => test.testId);
  cases.push(...(opts.cases ?? []).filter(id => !list.cases?.some(test => test.testId === id)));
  return withEnvironmentTunnel(
    { ...opts, maxConcurrency, requestTimeoutMs: waitRequestTimeoutMs({ ...opts, wait: true }) },
    deps,
    [...targets.values()],
    'run',
    context => {
      context.targets = targets;
      context.skipped = backend;
      return runTestlistRunCore(
        { ...opts, cases, wait: true, maxConcurrency },
        { ...deps, environmentTunnel: context },
      );
    },
  );
}

/** How many of a list's tests run at once through a tunnel: 5, or --max-concurrency up to 10. */
function tunnelListConcurrency(opts: RunTestlistRunOptions): number {
  const maxConcurrency = opts.concurrencyIsDefault ? 5 : opts.maxConcurrency;
  if (maxConcurrency > 10)
    throw localValidationError(
      'max-concurrency',
      'tunnel runs support at most 10 concurrent runs (default 5)',
    );
  return maxConcurrency;
}

/**
 * What `run --testlist` would start. The list and its environments are read as
 * a real run reads them, to tell whether it would open a tunnel; the tunnel is
 * not opened and the port is not probed. Report and summary files are a run's
 * results, so none is written.
 */
async function previewTestlistRun(
  opts: RunTestlistRunOptions,
  deps: TestListDeps,
): Promise<RunPreview> {
  const client = makeClient(opts, deps);
  const listPath = `/testlist/${encodeURIComponent(opts.listId)}`;
  const tunnelProjects = new Set<string>();
  const skipped: NonNullable<RunPreview['skipped']> = [];
  let testIds = opts.cases;
  let list: CliTestListDetail | undefined;
  try {
    list = await readEnvironmentPreflight<CliTestListDetail>(client, listPath);
  } catch (err) {
    // As on a real run: an unreadable list is left to the request below to report.
    if (err instanceof InterruptError) throw err;
  }
  const cache = new Map();
  for (const test of list?.cases ?? []) {
    if (opts.cases?.length && !opts.cases.includes(test.testId)) continue;
    const target = await resolveEnvironmentRunTarget({
      client,
      testId: test.testId,
      knownTest: test,
      includeBackend: true,
      environment: list!.projectEnvironments?.find(row => row.projectId === test.projectId)
        ?.environmentName,
      noWait: opts.noWait,
      verbose: opts.verbose || opts.debug,
      stderr: () => {},
      cache,
    });
    if (!target) continue;
    if (test.type === 'backend') skipped.push({ testId: test.testId, reason: 'backend-test' });
    else tunnelProjects.add(test.projectId);
  }
  if (tunnelProjects.size) {
    tunnelListConcurrency(opts);
    // A tunnel run names its tests: the list's frontend tests, and any id the
    // caller named that the list does not hold, for the server to report.
    testIds = (list?.cases ?? [])
      .filter(
        test =>
          !skipped.some(row => row.testId === test.testId) &&
          (!opts.cases?.length || opts.cases.includes(test.testId)),
      )
      .map(test => test.testId);
    testIds.push(...(opts.cases ?? []).filter(id => !list?.cases?.some(t => t.testId === id)));
  }
  const response = await previewRequest('run --testlist', () =>
    client.post<{
      projects: Array<RunPreviewProject | RunPreviewRefusal>;
      notFound?: string[];
      credits: number;
    }>(`${listPath}/run/dry-run`, {
      body: {
        ...(testIds?.length ? { testIds } : {}),
        ...(tunnelProjects.size ? { tunnel: true } : {}),
      },
    }),
  );
  const preview: RunPreview = {
    dryRun: true,
    projects: response.projects.map(entry =>
      'refused' in entry ? entry : { ...entry, tunnel: tunnelProjects.has(entry.projectId) },
    ),
    ...(response.notFound?.length ? { notFound: response.notFound } : {}),
    ...(tunnelProjects.size && skipped.length ? { skipped } : {}),
    credits: response.credits,
  };
  makeOutput(opts.output, deps).print(preview, () => renderRunPreview(preview));
  // The exit the run would make, in the order it makes them.
  const starts = preview.projects.some(entry => !('refused' in entry));
  if (preview.projects.length && !starts)
    throw new CLIError('Nothing would start: every project of the list would be refused.', 6);
  if (preview.notFound?.length)
    throw new CLIError(
      `${preview.notFound.length} test ID(s) not in this list: ${preview.notFound.join(' ')}`,
      4,
    );
  if (!preview.projects.length && !opts.allowEmpty)
    throw new CLIError(
      'Nothing would start: the list has no test to run. Pass --allow-empty to exit 0 intentionally.',
      5,
    );
  return preview;
}

/**
 * Dispatch selected list members and optionally collect their terminal results.
 * On interruption, emit acknowledged runs and settled outcomes before rethrowing;
 * tunnel execution retains its separate cancellation and partial-output handling.
 */
async function runTestlistRunCore(opts: RunTestlistRunOptions, deps: TestListDeps = {}) {
  validateTestlistRunOptions(opts);
  const out = makeOutput(opts.output, deps);
  const stderrFn = terminalSafeWriter(deps.stderr);

  // Under --wait, raise the per-request timeout to cover --timeout (see helper).
  const client =
    deps.environmentTunnel?.client ??
    makeClient({ ...opts, requestTimeoutMs: waitRequestTimeoutMs(opts) }, deps);
  let resp: CliTestListRunResponse;
  if (deps.environmentTunnel) {
    const targets = deps.environmentTunnel.targets!;
    const groups = groupEnvironmentTargets(opts.cases ?? [...targets.keys()], targets);
    const responses: CliTestListRunResponse[] = [];
    // The group whose launch has been sent and not yet answered.
    let awaitingReceipt: string[] = [];
    try {
      for (const testIds of groups) {
        const target = targets.get(testIds[0]!);
        awaitingReceipt = testIds;
        const response = await client.triggerTestListRun(opts.listId, {
          testIds,
          maxConcurrency: target ? deps.environmentTunnel.maxConcurrency : opts.maxConcurrency,
          ...(target
            ? { targetUrl: target.targetUrl, tunnelClientId: deps.environmentTunnel.clientId }
            : {}),
        });
        awaitingReceipt = [];
        responses.push(response);
        if (target) {
          // The response also tells the tunnel which launch each result is in.
          await deps.environmentTunnel.confirm(
            response,
            response.accepted.flatMap(row => (row.runId ? [row.runId] : [])),
          );
          if (
            response.accepted.some(row => row.runId) &&
            (!Number.isInteger(response.maxConcurrency) ||
              response.maxConcurrency! < 1 ||
              response.maxConcurrency! > deps.environmentTunnel.maxConcurrency)
          ) {
            await deps.environmentTunnel.cancelActive();
            throw new ApiError({
              code: 'UNSUPPORTED',
              message: 'The server did not confirm the requested local concurrency limit.',
              nextAction: 'Upgrade the backend before retrying this local test-list run.',
              requestId: 'local',
              details: { field: 'maxConcurrency' },
            });
          }
        }
      }
    } catch (err) {
      // A first group with no receipt still has something to report: it may
      // have started, and the groups after it were never sent.
      const unconfirmed = writeOutcomeUnknown(err) ? awaitingReceipt : [];
      if (responses.length || unconfirmed.length)
        await emitEnvironmentDispatchPartial(
          responses,
          groups.flat(),
          opts,
          deps,
          'testlist',
          err,
          deps.environmentTunnel,
          NOT_A_MEMBER_NOTE,
          unconfirmed,
        );
      throw err;
    }
    resp = {
      ...responses[0]!,
      ...(deps.environmentTunnel.skipped?.length
        ? { skipped: deps.environmentTunnel.skipped }
        : {}),
      accepted: responses.flatMap(row => row.accepted),
      conflicts: responses.flatMap(row => row.conflicts),
      deferred: responses.flatMap(row => row.deferred),
      ...(responses.some(row => row.notFound)
        ? { notFound: responses.flatMap(row => row.notFound ?? []) }
        : {}),
    };
  } else {
    resp = await client.triggerTestListRun(opts.listId, {
      ...(opts.cases?.length ? { testIds: opts.cases } : {}),
      maxConcurrency: opts.maxConcurrency,
    });
  }

  // Partial `--case` miss: some ids were not members of this list. The matched
  // subset still dispatched; a FULL miss is a 404 upstream and never reaches
  // here. Warn on stderr so JSON stdout stays the machine payload (the ids are
  // also carried on `resp.notFound`).
  if (resp.notFound && resp.notFound.length > 0) {
    stderrFn(
      `warning: ${resp.notFound.length} test ID(s) not in this list, skipped: ${terminalSafeLine(resp.notFound.join(' '))}`,
    );
  }
  if (resp.accepted.length > 0) {
    const link = billingConflictLink(resp.conflicts, client.resolvedBaseUrl);
    if (link) stderrFn(`[advisory] Billing refusal for some tests.${link}`);
  }

  const { accepted, ...dispatchMetadata } = resp;
  // The server decides healing per run and still sends its decision for older
  // CLIs; it is not part of this CLI's output.
  delete (dispatchMetadata as { autoHeal?: unknown }).autoHeal;
  const runIds = launchIds(accepted);
  const receipts = runIds.map(runId => ({ runId }));
  const dispatched = accepted.map(listResultReceipt);
  const outputOptions = {
    receipts,
    dispatched,
    wait: opts.wait,
    buckets: dispatchMetadata,
    notFoundNote: NOT_A_MEMBER_NOTE,
    cancellation: deps.environmentTunnel?.cancellation,
  };

  // All-conflict: nothing new dispatched because every targeted case is already
  // in flight → exit 6, for BOTH --wait and non-wait (a --wait over zero accepted
  // would otherwise no-op straight to exit 0). Distinct from the empty/no-match
  // case (accepted AND conflicts both empty), which flows through the tail
  // below so its CI artifacts are still emitted before `assertDispatched`.
  if (resp.accepted.length === 0 && resp.conflicts.length > 0) {
    const { output, summary } = buildRunOutput(outputOptions);
    out.print({ ...output, ...dispatchMetadata }, () =>
      renderRunResults(
        output.runs,
        output.results,
        opts.wait ? summary : undefined,
        conflictRows(resp.conflicts),
      ),
    );
    recordBatchOutcome({
      accepted: 0,
      conflicts: resp.conflicts,
      deferred: resp.deferred.length,
      skipped: 0,
    });
    // Surface the exit-6 in CI too (only under --wait, the CI-artifact contract):
    // an all-conflict re-run — every targeted case already in flight — otherwise
    // exits 6 with no ::error:: annotation and no summary file. The conflicts fold
    // into the summary as non-passed rows. The non-wait path never emits CI
    // artifacts, matching the main tail below.
    if (opts.wait) {
      if (opts.report === 'junit' && opts.reportFile !== undefined) {
        const file = opts.reportFile;
        const suiteName = opts.reportSuiteName ?? `testsprite:testlist:${opts.listId}`;
        await writeReportOwing(
          true,
          () =>
            writeJUnitReportFile(
              file,
              buildJUnitReport({
                suiteName,
                classname: `testlist:${opts.listId}`,
                results: skippedJUnitResultsFromSummary(summary),
              }),
            ),
          stderrFn,
          { label: 'run' },
        );
      }
      emitCiArtifacts(
        summary,
        opts,
        {
          env: deps.env ?? process.env,
          stdout: deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`)),
          stderr: stderrFn,
        },
        'run',
      );
    }
    // Every case refused for credits → exit 12, the same INSUFFICIENT_CREDITS
    // envelope the single-run route answers (a rate-deferred remainder is exit 7
    // below; `isAllCreditsRefusal` requires an empty deferred set).
    if (isAllCreditsRefusal(resp)) {
      throw insufficientCreditsConflictError(resp.conflicts, client.resolvedBaseUrl);
    }
    if (isPausedRefusal(resp)) {
      throw pausedConflictError(resp.conflicts, client.resolvedBaseUrl);
    }
    // `run wait` takes the launch holding each in-flight case; a conflict the
    // backend named no launch for has no command to offer.
    const poll = waitCommand(
      resp.conflicts.map(c => ({ resultId: c.currentResultId, runId: c.currentRunId })),
    );
    // Name the causes instead of blanket "already in flight" — a list pinned to
    // a local env or a view-only project is not something to poll. The poll hint
    // is emitted only for the cases that actually have an in-flight run. A
    // paused (`billing_hold`) / insufficient_credits conflict riding along a NON-uniform
    // mix (the uniform cases already threw above) still needs its upgrade
    // link — `accepted.length` is 0 in this whole branch, so the advisory
    // printed earlier (guarded on `accepted.length > 0`) never showed it.
    throw new CLIError(
      `Nothing dispatched — ${resp.conflicts.length} conflict(s): ${summarizeConflicts(resp.conflicts)}` +
        (poll ? `. Poll in-flight runs: ${poll}` : '') +
        billingConflictLink(resp.conflicts, client.resolvedBaseUrl),
      6,
    );
  }

  if (!opts.wait) {
    // Print what dispatched, or the empty/no-match reason.
    const { output } = buildRunOutput(outputOptions);
    const launch = { ...output, ...dispatchMetadata };
    out.print(launch, () =>
      resp.accepted.length > 0
        ? renderRunResults(output.runs, output.results, undefined, conflictRows(resp.conflicts))
        : `No runs dispatched${resp.reason ? ` (${terminalSafeLine(resp.reason)})` : ''}.`,
    );
    recordBatchOutcome({
      accepted: resp.accepted.length,
      conflicts: resp.conflicts,
      deferred: resp.deferred.length,
      skipped: 0,
    });
    assertNoDeferred(resp);
    assertNoNotFound(resp);
    assertDispatched(resp, opts.allowEmpty === true, stderrFn);
    return launch;
  }

  for (const runId of runIds) stderrFn(`Run ${terminalSafeLine(runId)}`);
  const deadline = deps.environmentTunnel?.deadlineMs ?? Date.now() + opts.timeoutSeconds * 1000;
  const outcomes = new Map<string, RunWaitOutcome>();
  let failure: unknown;
  let requestTimedOut = false;
  if (resp.accepted.some(row => !row.runId))
    failure = new ApiError({
      code: 'UNSUPPORTED',
      message: 'The test-list response did not identify every execution.',
      nextAction: 'Update the server before waiting on this test list.',
      requestId: 'local',
      details: {},
    });
  if (!failure) {
    const stopped = new AbortController();
    await Promise.all(
      runIds.map(async runId => {
        if (stopped.signal.aborted) return;
        try {
          const outcome = await waitForRun(client, runId, {
            deadline,
            signal: stopped.signal,
            shutdown: deps.shutdown ?? globalShutdown,
            sleep: deps.sleep,
            onRead: async (snapshot, signal) => {
              outcomes.set(runId, { ...snapshot, runId, timedOut: false, missingResultIds: [] });
              await deps.environmentTunnel?.onRead(snapshot, signal);
            },
          });
          outcomes.set(runId, outcome);
        } catch (err) {
          if (err instanceof ApiError)
            outcomes.set(runId, {
              ...(outcomes.get(runId) ?? {
                runId,
                run: null,
                results: [],
                timedOut: false,
                missingResultIds: [],
              }),
              error: err,
            });
          else {
            if (failure === undefined || err instanceof InterruptError) failure = err;
            if (err instanceof RequestTimeoutError) requestTimedOut = true;
            else stopped.abort(err);
          }
          if (err instanceof TunnelLostError) stopped.abort(err);
        }
      }),
    );
  }
  // Keep launch order even when independent reads finish in a different order.
  const observed = new Map(outcomes);
  outcomes.clear();
  for (const runId of runIds) {
    const outcome = observed.get(runId);
    if (outcome) outcomes.set(runId, outcome);
  }
  if (failure === undefined || failure instanceof RequestTimeoutError) {
    failure =
      resolveRunWaitFailure(
        [...outcomes.values()],
        { timeoutSeconds: opts.timeoutSeconds },
        failure,
      ) ?? undefined;
  }
  const tunnel = deps.environmentTunnel;
  if (failure && tunnel) await tunnel.cancelActive();
  const {
    output,
    members: results,
    summary,
    diagnosticRows,
    unfinishedRuns,
  } = buildRunOutput({
    ...outputOptions,
    outcomes,
    failure,
    requestTimedOut,
  });
  const launch = { ...output, ...dispatchMetadata };
  out.print(launch, () =>
    renderRunResults(output.runs, output.results, summary, conflictRows(resp.conflicts)),
  );
  recordBatchOutcome({
    accepted: resp.accepted.length,
    conflicts: resp.conflicts,
    deferred: resp.deferred.length,
    skipped: tunnel?.skipped?.length ?? 0,
    results,
  });
  emitCiArtifacts(
    summary,
    opts,
    {
      env: deps.env ?? process.env,
      stdout: deps.stdout ?? (line => process.stdout.write(`${line}\n`)),
      stderr: stderrFn,
    },
    'run',
  );
  const empty = resp.accepted.length === 0 && resp.conflicts.length === 0;
  const owesExit =
    failure !== undefined ||
    resp.deferred.length > 0 ||
    (resp.notFound?.length ?? 0) > 0 ||
    (empty && opts.allowEmpty !== true);
  if (opts.report === 'junit' && opts.reportFile) {
    const file = opts.reportFile;
    await writeReportOwing(
      owesExit,
      () =>
        writeJUnitReportFile(
          file,
          buildJUnitReport({
            suiteName: opts.reportSuiteName ?? `testsprite:testlist:${opts.listId}`,
            classname: `testlist:${opts.listId}`,
            results: [
              ...results,
              ...diagnosticRows,
              ...skippedJUnitResultsFromSummary(summary, results),
            ],
          }),
        ),
      stderrFn,
      { label: 'run' },
    );
  }
  if (failure instanceof InterruptError && unfinishedRuns.length) {
    markRunWaitInterrupt(failure, unfinishedRuns);
    if (!tunnel || tunnel.session.adopted)
      stderrFn(interruptDetachMessage(failure, unfinishedRuns));
  }
  if (failure) throw failure;
  assertNoDeferred(resp);
  assertNoNotFound(resp);
  assertDispatched(resp, opts.allowEmpty === true, stderrFn);
  return launch;
}

/** One line per refused member: `<in-flight result or (none)>  <testId>  <reason>`. */
function conflictRows(conflicts: readonly RunConflict[]): string[] {
  // Reason-aware: a view-only / un-runnable / not-found case is no longer
  // mislabelled "already-in-flight" (see describeConflict).
  return conflicts.map(
    c =>
      `${terminalSafeLine(c.currentResultId ?? '(none)')}  ${terminalSafeLine(c.testId)}  ${terminalSafeLine(describeConflict(c))}`,
  );
}

// ── text renderers ───────────────────────────────────────────────────────────

/**
 * Print test lists under the output names (`lastRunId`). The caller keeps the
 * lists as the backend sent them.
 */
function printTestLists(
  out: Output,
  lists: CliTestList[],
  options: { columns?: string; noHeader?: boolean },
): void {
  out.print(lists, data => renderTestListListText(data as Array<CliTestList>, options));
}

/** Print one list's detail under the output names; see {@link printTestLists}. */
function printTestListDetail(out: Output, detail: CliTestListDetail): void {
  out.print(detail, data => renderTestListDetailText(data as CliTestListDetail));
}

const TESTLIST_COLUMNS: ReadonlyArray<TextTableColumn<CliTestList>> = [
  { header: 'ID', width: rows => Math.max(2, ...rows.map(r => r.id.length)), render: r => r.id },
  {
    header: 'NAME',
    width: rows => Math.max(4, ...rows.map(r => r.name.length)),
    render: r => r.name,
  },
  { header: 'CASES', width: 5, render: r => String(r.caseCount) },
  // Fixed 36 (a UUID); `width: 0` (skip-padding) is only valid on the LAST
  // column, and UPDATED is last — a `width: 0` here would leave LAST RUN
  // unpadded and drift UPDATED per row (UUID 36 chars vs "(none)" 6 chars).
  { header: 'LAST RUN', width: 36, render: r => r.lastRunId ?? '(none)' },
  { header: 'UPDATED', width: 0, render: r => r.updatedAt },
];

function renderTestListListText(
  items: Array<CliTestList>,
  options: { columns?: string; noHeader?: boolean } = {},
): string {
  if (items.length === 0) return 'No test lists.';
  return renderTextTable(items, TESTLIST_COLUMNS, {
    columns: options.columns,
    noHeader: options.noHeader,
  });
}

function renderTestListDetailText(d: CliTestListDetail): string {
  const lines: string[] = [
    `ID:        ${terminalSafeLine(d.id)}`,
    `Name:      ${terminalSafeLine(d.name)}`,
    `Cases:     ${d.stats.total} (passed ${d.stats.passed}, failed ${d.stats.failed}, blocked ${d.stats.blocked}, running ${d.stats.running})`,
  ];
  if (d.projectEnvironments.length > 0) {
    lines.push(
      `Envs:      ${d.projectEnvironments
        .map(e => `${terminalSafeLine(e.projectId)}:${terminalSafeLine(e.environmentName)}`)
        .join(', ')}`,
    );
  }
  lines.push(`Last run:  ${terminalSafeLine(d.lastRunId ?? '(none)')}`);
  lines.push(`Updated:   ${terminalSafeLine(d.updatedAt)}`);
  if (d.cases.length > 0) {
    lines.push('');
    const caseTable = renderTextTable(d.cases, [
      {
        header: 'TEST_ID',
        width: rows => Math.max(7, ...rows.map(c => c.testId.length)),
        render: c => c.testId,
      },
      { header: 'TYPE', width: 8, render: c => c.type },
      {
        header: 'TITLE',
        width: rows => Math.max(5, ...rows.map(c => (c.title ?? '').length)),
        render: c => c.title ?? '',
      },
      { header: 'STATUS', width: 0, render: c => c.status ?? '' },
    ]);
    lines.push(caseTable);
  }
  return lines.join('\n');
}

// ── command wiring ───────────────────────────────────────────────────────────

export function createTestListCommand(deps: TestListDeps = {}): Command {
  const testlist = new Command('testlist').description('Manage test lists (groups of tests)');

  testlist
    .command('list')
    .description('List test lists visible to the API key')
    .option('--columns <list>', 'select/reorder text table columns (comma-separated keys)')
    .option('--no-header', 'suppress the text table header row')
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (cmdOpts: { columns?: string; header?: boolean }, command: Command) => {
      await runTestlistList(
        {
          ...resolveCommonOptions(command, deps.env),
          columns: cmdOpts.columns,
          noHeader: cmdOpts.header === false,
        },
        deps,
      );
    });

  testlist
    .command('get <list-id>')
    .description('Get a test list with its cases')
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (listId: string, _cmdOpts, command: Command) => {
      await runTestlistGet({ ...resolveCommonOptions(command, deps.env), listId }, deps);
    });

  testlist
    .command('create')
    .description('Create a test list')
    .option('--name <name>', 'test-list name (required)')
    .option(
      '--project-env <projectId:env>',
      'project+environment pair the list runs against (repeatable)',
      collectRepeatable,
      [] as string[],
    )
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (cmdOpts: { name?: string; projectEnv?: string[] }, command: Command) => {
      await runTestlistCreate(
        {
          ...resolveCommonOptions(command, deps.env),
          name: cmdOpts.name,
          projectEnv: cmdOpts.projectEnv,
        },
        deps,
      );
    });

  testlist
    .command('update <list-id>')
    .description('Update a test list (name and/or environments)')
    .option('--name <name>', 'new name')
    .option(
      '--project-env <projectId:env>',
      'replace the env mapping with these pairs (repeatable)',
      collectRepeatable,
      [] as string[],
    )
    .option('--clear-project-env', 'remove all environment mappings from the list')
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(
      async (
        listId: string,
        cmdOpts: {
          name?: string;
          projectEnv?: string[];
          clearProjectEnv?: boolean;
        },
        command: Command,
      ) => {
        await runTestlistUpdate(
          {
            ...resolveCommonOptions(command, deps.env),
            listId,
            name: cmdOpts.name,
            projectEnv: cmdOpts.projectEnv,
            clearProjectEnv: cmdOpts.clearProjectEnv,
          },
          deps,
        );
      },
    );

  testlist
    .command('delete <list-id>')
    .description('Delete a test list and its schedules (requires --confirm)')
    .option('--confirm', 'confirm the destructive delete (required unless --dry-run)')
    .option(
      '--dry-run',
      'List the schedules that would be deleted with the list, and delete nothing',
    )
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(
      async (
        listId: string,
        cmdOpts: { confirm?: boolean; dryRun?: boolean },
        command: Command,
      ) => {
        const common = resolveCommonOptions(command, deps.env);
        if (cmdOpts.dryRun) {
          await runTestlistDeletePreview({ ...common, listId }, deps);
          return;
        }
        await runTestlistDelete(
          {
            ...common,
            listId,
            confirm: cmdOpts.confirm,
          },
          deps,
        );
      },
    );

  testlist
    .command('add <list-id> <test-id...>')
    .description('Add one or more tests to a test list')
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(
      async (
        listId: string,
        testIds: string[],
        _cmdOpts: Record<string, never>,
        command: Command,
      ) => {
        await runTestlistAdd(
          {
            ...resolveCommonOptions(command, deps.env),
            listId,
            testIds,
          },
          deps,
        );
      },
    );

  testlist
    .command('remove <list-id> <test-id...>')
    .description('Remove one or more tests from a test list')
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(
      async (
        listId: string,
        testIds: string[],
        _cmdOpts: Record<string, never>,
        command: Command,
      ) => {
        await runTestlistRemove(
          {
            ...resolveCommonOptions(command, deps.env),
            listId,
            testIds,
          },
          deps,
        );
      },
    );

  return testlist;
}

/** Root run's list mode keeps this module's parsers and native list receipt. */
export async function runTestlistRunFromCommand(
  command: Command,
  listId: string,
  testIds: string[],
  deps: TestListDeps = {},
): Promise<void> {
  const opts = command.opts<{
    dryRun?: boolean;
    wait?: boolean;
    timeout?: string;
    maxConcurrency?: string;
    report?: string;
    reportFile?: string;
    reportSuiteName?: string;
    ghOutput?: boolean;
    summaryFile?: string;
    allowEmpty?: boolean;
  }>();
  await runTestlistRun(
    {
      ...resolveCommonOptions(command, deps.env),
      dryRun: opts.dryRun === true,
      listId,
      cases: testIds.length ? testIds : undefined,
      wait: opts.wait === true,
      noWait: command.getOptionValueSource('wait') === 'cli' && opts.wait === false,
      concurrencyIsDefault: opts.maxConcurrency === undefined,
      timeoutSeconds: parseTestlistTimeoutFlag(opts.timeout),
      maxConcurrency: parseTestlistConcurrencyFlag(opts.maxConcurrency),
      report: parseJUnitReportFormat(opts.report),
      reportFile: opts.reportFile,
      reportSuiteName: opts.reportSuiteName,
      ghOutput: opts.ghOutput,
      summaryFile: opts.summaryFile,
      allowEmpty: opts.allowEmpty === true,
    },
    deps,
  );
}
