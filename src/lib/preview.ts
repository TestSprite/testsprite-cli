/**
 * `--dry-run`: what a command would change or charge, read from the server.
 * A preview reads live state and writes nothing. The five commands that take
 * the flag share the request guard and the text renderers here, so each one
 * fails and reads the same way.
 */
import { ApiError, ROUTE_MISSING_REASON } from './errors.js';
import { terminalSafeLine } from './terminal-text.js';

/** The commands that take `--dry-run`, as a user types them. */
export const DRY_RUN_COMMANDS = [
  'run',
  'ci run',
  'project delete',
  'testlist delete',
  'project env delete',
] as const;

interface Named {
  id: string;
  name: string;
}

export interface RunPreviewTest {
  testId: string;
  title: string;
  /** False for a test the server adds because a requested test depends on it. */
  requested: boolean;
  blocked?: { reason: string; message?: string };
}

export interface RunPreviewProject {
  projectId: string;
  total: number;
  /** Integration tests the run runs after `tests`; they are in `credits`, not in `total`. */
  integrationTests?: number;
  tests: RunPreviewTest[];
  held: Array<{ testId: string; runId: string; resultId: string }>;
  /** Without an id the run would create it; null is a temporary one for the target URL. */
  environment: { id?: string; name: string } | null;
  createsEnvironment: boolean;
  targetUrl: string | null;
  credits: number;
}

export interface RunPreviewRefusal {
  projectId: string;
  testIds: string[];
  refused: { reason: string; message?: string };
  /** The runs holding the tests, when that is the refusal. */
  held?: Array<{ testId: string; runId: string; resultId: string }>;
}

export type RunPreviewEntry = (RunPreviewProject & { tunnel: boolean }) | RunPreviewRefusal;

export interface RunPreview {
  dryRun: true;
  projects: RunPreviewEntry[];
  /** Requested ids that are not in the test list. */
  notFound?: string[];
  /** Tests the CLI would leave out before asking the server. */
  skipped?: Array<{ testId: string; reason: string }>;
  credits: number;
}

export interface ProjectDeleteImpact {
  projectId: string;
  name: string;
  tests: number;
  environments: string[];
  schedules: Named[];
  testLists: Array<Named & { tests: number }>;
  runsInFlight: string[];
}

export interface TestListDeleteImpact {
  listId: string;
  name: string;
  schedules: Named[];
}

export interface EnvironmentDeleteImpact {
  name: string;
  isDefault: boolean;
  schedules: Named[];
  testLists: Named[];
}

/**
 * Run a preview request. A server that predates the preview answers with its
 * router's 404; that is said plainly, and the real request is never sent in
 * its place. Every other error is the one the real command would get.
 */
export async function previewRequest<T>(command: string, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (err) {
    if (err instanceof ApiError && err.details.reason === ROUTE_MISSING_REASON) {
      throw new ApiError({
        code: 'UNSUPPORTED',
        message: `This server cannot preview \`testsprite ${command}\` yet.`,
        nextAction:
          'Nothing was changed. The preview needs a newer server; retry it once the server is updated.',
        requestId: err.requestId,
        details: { reason: 'dry-run-unsupported' },
      });
    }
    throw err;
  }
}

function isRefusal(entry: RunPreviewEntry): entry is RunPreviewRefusal {
  return 'refused' in entry;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function formatCredits(credits: number): string {
  return `${Number(credits.toFixed(2))} credit${credits === 1 ? '' : 's'}`;
}

function namedLines(rows: readonly Named[]): string[] {
  return rows.map(row => `    ${terminalSafeLine(row.name)} (${terminalSafeLine(row.id)})`);
}

function renderRunProject(entry: RunPreviewEntry): string[] {
  const lines = [`Project ${terminalSafeLine(entry.projectId)}`];
  if (isRefusal(entry)) {
    lines.push(
      `  would not run (${terminalSafeLine(entry.refused.reason)})${
        entry.refused.message ? `: ${terminalSafeLine(entry.refused.message)}` : ''
      }`,
      ...(entry.held
        ? entry.held.map(
            row => `    ${terminalSafeLine(row.testId)}  run ${terminalSafeLine(row.runId)}`,
          )
        : [`  tests: ${entry.testIds.map(terminalSafeLine).join(', ')}`]),
    );
    return lines;
  }
  const environment = entry.environment
    ? `${terminalSafeLine(entry.environment.name)}${entry.createsEnvironment ? ' (would be created)' : ''}`
    : 'a temporary environment (would be created)';
  lines.push(`  environment: ${environment}`);
  if (entry.targetUrl) lines.push(`  target URL:  ${terminalSafeLine(entry.targetUrl)}`);
  lines.push(`  tunnel:      ${entry.tunnel ? 'would open' : 'none'}`);
  const starting = entry.tests.filter(test => !test.blocked);
  const blocked = entry.tests.filter(test => test.blocked);
  const describe = (test: RunPreviewTest): string =>
    `${terminalSafeLine(test.testId)}  ${terminalSafeLine(test.title)}${
      test.requested ? '' : '  (dependency)'
    }`;
  lines.push(`  would start ${plural(starting.length, 'test')}${starting.length ? ':' : ''}`);
  for (const test of starting) lines.push(`    ${describe(test)}`);
  if (blocked.length) {
    lines.push(`  blocked, would not run (${blocked.length}):`);
    for (const test of blocked)
      lines.push(
        `    ${describe(test)}: ${terminalSafeLine(test.blocked!.message ?? test.blocked!.reason)}`,
      );
  }
  if (entry.held.length) {
    lines.push(`  held by another run, would not start (${entry.held.length}):`);
    for (const held of entry.held)
      lines.push(`    ${terminalSafeLine(held.testId)}  run ${terminalSafeLine(held.runId)}`);
  }
  if (entry.integrationTests)
    lines.push(
      `  then ${plural(entry.integrationTests, 'integration test')}, run once these finish`,
    );
  lines.push(`  estimated cost: ${formatCredits(entry.credits)}`);
  return lines;
}

export function renderRunPreview(preview: RunPreview): string {
  const lines = ['[dry-run] Nothing was started or charged.'];
  for (const entry of preview.projects) lines.push('', ...renderRunProject(entry));
  if (preview.projects.length === 0) lines.push('', 'No tests would start.');
  if (preview.skipped?.length) {
    lines.push('', `Left out (${preview.skipped.length}):`);
    for (const row of preview.skipped)
      lines.push(`  ${terminalSafeLine(row.testId)}  ${terminalSafeLine(row.reason)}`);
  }
  if (preview.notFound?.length)
    lines.push('', `Not in the test list: ${preview.notFound.map(terminalSafeLine).join(', ')}`);
  if (preview.projects.length > 1)
    lines.push('', `Estimated cost in total: ${formatCredits(preview.credits)}`);
  return lines.join('\n');
}

export function renderProjectDeleteImpact(impact: ProjectDeleteImpact): string {
  const lines = [
    '[dry-run] Nothing was deleted.',
    `Deleting project ${terminalSafeLine(impact.name)} (${terminalSafeLine(impact.projectId)}) would delete:`,
    `  ${plural(impact.tests, 'test')} and their results`,
    `  ${plural(impact.environments.length, 'environment')}${
      impact.environments.length ? `: ${impact.environments.map(terminalSafeLine).join(', ')}` : ''
    }`,
    `  ${plural(impact.schedules.length, 'schedule')}${impact.schedules.length ? ':' : ''}`,
    ...namedLines(impact.schedules),
  ];
  if (impact.testLists.length) {
    lines.push(
      `${plural(impact.testLists.length, 'test list')} would lose tests (the lists stay):`,
      ...impact.testLists.map(
        list =>
          `    ${terminalSafeLine(list.name)} (${terminalSafeLine(list.id)}): ${plural(list.tests, 'test')}`,
      ),
    );
  }
  if (impact.runsInFlight.length) {
    lines.push(
      `${plural(impact.runsInFlight.length, 'run')} still in flight would be deleted with it:`,
      ...impact.runsInFlight.map(runId => `    ${terminalSafeLine(runId)}`),
    );
  }
  return lines.join('\n');
}

export function renderTestListDeleteImpact(impact: TestListDeleteImpact): string {
  return [
    '[dry-run] Nothing was deleted.',
    `Deleting test list ${terminalSafeLine(impact.name)} (${terminalSafeLine(impact.listId)}) would delete:`,
    `  ${plural(impact.schedules.length, 'schedule')}${impact.schedules.length ? ':' : ''}`,
    ...namedLines(impact.schedules),
    'Its tests stay in their projects.',
  ].join('\n');
}

export function renderEnvironmentDeleteImpact(impact: EnvironmentDeleteImpact): string {
  const lines = ['[dry-run] Nothing was deleted.'];
  if (impact.isDefault)
    lines.push(
      `Environment ${terminalSafeLine(impact.name)} is the project default, so the delete would be refused. Make another environment the default first.`,
    );
  lines.push(
    `Deleting environment ${terminalSafeLine(impact.name)} would remove its stored credentials. Still pointing at it:`,
    `  ${plural(impact.schedules.length, 'schedule')} pinned to it${impact.schedules.length ? ':' : ''}`,
    ...namedLines(impact.schedules),
    `  ${plural(impact.testLists.length, 'test list')} mapped to it${
      impact.testLists.length ? ':' : ''
    }`,
    ...namedLines(impact.testLists),
  );
  return lines.join('\n');
}
