/**
 * Local e2e tests for `setup`'s agent detection, through the real built binary.
 *
 * Every case runs the real `setup` against a temp project and a temp home,
 * with the key check answered by a preloaded fetch, so nothing leaves the
 * machine or touches the user's files. The point of testing this end to end
 * rather than only in units: the wiring that decides which targets to install
 * for spans the flag parser, the detector, and `runInstall`, and the failure
 * mode is a successful-looking run that installs for the wrong agent.
 *
 * Run via: `npm run test:e2e` (builds first).
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SKILLS, pathFor } from '../../src/lib/agent-targets.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const BIN_PATH = join(REPO_ROOT, 'dist', 'index.js');
const FETCH_FIXTURE = join(REPO_ROOT, 'test', 'helpers', 'setup-fetch.mjs');

beforeAll(() => {
  if (!existsSync(BIN_PATH)) {
    throw new Error('dist/index.js not found — run `npm run test:e2e` which builds first.');
  }
});

/**
 * A neutral environment. The child inherits this process's env, so an agent
 * variable set by whatever is running the suite would otherwise be detected as
 * the caller — passing locally and failing in CI, or the reverse. `HOME` /
 * `USERPROFILE` are redirected for the same reason credentials are: keep the
 * run out of the real user's files (see setup.e2e.test.ts).
 */
function neutralEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    CLAUDECODE: '',
    CLAUDE_CODE_ENTRYPOINT: '',
    CURSOR_AGENT: '',
  };
}

const tmpDirs: string[] = [];

function freshProject(): string {
  const d = mkdtempSync(join(tmpdir(), 'ts-detect-e2e-'));
  tmpDirs.push(d);
  return d;
}

/** Where the run writes its credentials: never the project, never the real home. */
function freshHome(): string {
  const d = mkdtempSync(join(tmpdir(), 'ts-detect-e2e-home-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Create a file (and its parents) inside the temp project. */
function write(root: string, rel: string, body = 'team convention\n'): void {
  const full = join(root, rel);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixture write into this test's own mkdtempSync-created temp project, not user input.
  mkdirSync(dirname(full), { recursive: true });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above.
  writeFileSync(full, body, 'utf8');
}

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runSetup(project: string, extraArgs: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync(
    'node',
    [
      '--import',
      pathToFileURL(FETCH_FIXTURE).href,
      BIN_PATH,
      'setup',
      '--api-key',
      'sk-user-detect-e2e',
      '--dir',
      project,
      ...extraArgs,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        TESTSPRITE_NO_TELEMETRY: '1',
        TESTSPRITE_NO_UPDATE_NOTIFIER: '1',
        ...neutralEnv(freshHome()),
        ...env,
      },
    },
  );
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  } satisfies CliResult;
}

/** Whether the run wrote a target's verify skill into the project. */
const installed = (project: string, target: Parameters<typeof pathFor>[0]) =>
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a path inside this test's own mkdtempSync-created temp project.
  existsSync(join(project, pathFor(target, 'testsprite-verify')));

describe('setup detects the agents a project uses', () => {
  it('installs for codex when AGENTS.md is the only signal', () => {
    const project = freshProject();
    write(project, 'AGENTS.md', '# Contributing\n\nRun the tests before pushing.\n');

    const r = runSetup(project);

    expect(r.status).toBe(0);
    expect(r.stderr).toContain('detected codex');
    expect(r.stdout).toContain('codex');
    expect(installed(project, 'claude')).toBe(false);
  });

  it('installs for every detected agent when a project uses more than one', () => {
    const project = freshProject();
    write(project, '.clinerules/team-style.md');
    write(project, '.kiro/steering/product.md');

    const r = runSetup(project);

    expect(r.status).toBe(0);
    expect(installed(project, 'cline')).toBe(true);
    expect(installed(project, 'kiro')).toBe(true);
    expect(installed(project, 'claude')).toBe(false);
  });

  it('falls back to claude in an empty project and names the fallback', () => {
    const project = freshProject();

    const r = runSetup(project);

    expect(r.status).toBe(0);
    expect(r.stderr).toContain('no coding agent detected');
    expect(r.stderr).toContain('--agent');
    expect(installed(project, 'claude')).toBe(true);
  });

  it('does not read its own installed skills as a detected agent', () => {
    // Second run in a project the first run wrote to. If our own files counted,
    // the fallback would harden into a permanent answer.
    const project = freshProject();
    for (const skill of DEFAULT_SKILLS) write(project, pathFor('claude', skill), '# skill\n');

    // --force: the seeded files are not this version's, and the install replaces them.
    const r = runSetup(project, ['--force']);

    expect(r.status).toBe(0);
    expect(r.stderr).toContain('no coding agent detected');
  });

  it('detects the calling agent from the environment with no repo trace at all', () => {
    const project = freshProject();

    const r = runSetup(project, [], { CURSOR_AGENT: '1' });

    expect(r.status).toBe(0);
    expect(r.stderr).toContain('detected cursor');
    expect(installed(project, 'cursor')).toBe(true);
  });

  it('honours an explicit --agent over both the environment and the repo', () => {
    const project = freshProject();
    write(project, '.cursor/rules/team-style.mdc');

    const r = runSetup(project, ['--agent', 'kiro'], { CLAUDECODE: '1' });

    expect(r.status).toBe(0);
    expect(installed(project, 'kiro')).toBe(true);
    expect(installed(project, 'cursor')).toBe(false);
    expect(r.stderr).not.toContain('detected');
  });
});
