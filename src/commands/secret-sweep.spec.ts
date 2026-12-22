/**
 * Fixture-password sweep across every credential-taking command: drives each
 * one with a distinctive fixture password, in every output mode and with
 * `--debug` on (debug lines route through the same `stderr` sink), and
 * asserts the fixture value appears in NONE of stdout / stderr — real
 * network path.
 *
 * This is a cross-cutting proof, not a replacement for the focused specs
 * next to each command (`project-env.spec.ts`, `project-account.spec.ts`),
 * which cover the individual behaviors (mutual exclusion) with
 * mutation-proven red/green cycles.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProjectDeps } from './project.js';
import {
  accountCreateBodyOf,
  accountUpdateBodyOf,
  runAccountCreate,
  runAccountUpdate,
} from './project-account.js';
import { runEnvCreate, runEnvUpdate } from './project-env.js';

const FIXTURE_PASSWORD = 'hunter2-FIXTURE-SWEEP-DO-NOT-PRINT';

function makeCreds(): { credentialsPath: string; passwordFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'cli-secret-sweep-'));
  const credentialsPath = join(dir, 'credentials');
  const passwordFile = join(dir, 'password.txt');

  mkdirSync(dir, { recursive: true });

  writeFileSync(
    credentialsPath,
    `[default]\napi_url = http://localhost:13599\napi_key = sk-user-test\n`,
    { mode: 0o600 },
  );
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture: `passwordFile` is inside this function's own mkdtempSync temp dir
  writeFileSync(passwordFile, `${FIXTURE_PASSWORD}\n`, { mode: 0o600 });
  return { credentialsPath, passwordFile };
}

function capture(): {
  deps: Pick<ProjectDeps, 'stdout' | 'stderr'>;
  all: () => string;
} {
  const lines: string[] = [];
  return {
    deps: {
      stdout: (l: string) => lines.push(l),
      stderr: (l: string) => lines.push(l),
    },
    all: () => lines.join('\n'),
  };
}

function fetchReturning(body: unknown): typeof globalThis.fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof globalThis.fetch;
}

const ENV_RESPONSE = {
  environment: {
    id: '10cde22f-f017-415c-b7e5-f236cb564e28',
    name: 'demo',
    url: 'https://demo.example.com',
    isDefault: false,
    api: { auth: 'bearer', credentialSet: true, headers: {}, authError: '' },
    updatedAt: '2026-09-09T00:00:00.000Z',
  },
};

const ACCOUNT_RESPONSE = {
  account: {
    name: 'admin',
    testCount: 0,
    environments: [{ environment: 'demo', signIn: 'account', username: 'qa@example.com' }],
  },
  created: true,
  nextAction: null,
};

describe('fixture-password sweep — never appears in stdout, stderr, or --debug output', () => {
  const outputs = ['text', 'json'] as const;

  it.each(outputs)('project env create --output %s', async output => {
    const { credentialsPath } = makeCreds();
    const { deps, all } = capture();
    await runEnvCreate(
      {
        profile: 'default',
        output,
        debug: true,
        projectId: 'proj_1',
        name: 'sweep',
        url: 'https://sweep.example.com',
        auth: 'bearer',
        credential: FIXTURE_PASSWORD,
      },
      { credentialsPath, fetchImpl: fetchReturning(ENV_RESPONSE), ...deps },
    );
    expect(all()).not.toContain(FIXTURE_PASSWORD);
  });

  it.each(outputs)('project env update --output %s', async output => {
    const { credentialsPath } = makeCreds();
    const { deps, all } = capture();
    await runEnvUpdate(
      {
        profile: 'default',
        output,
        debug: true,
        projectId: 'proj_1',
        name: 'sweep',
        credential: FIXTURE_PASSWORD,
      },
      { credentialsPath, fetchImpl: fetchReturning(ENV_RESPONSE), ...deps },
    );
    expect(all()).not.toContain(FIXTURE_PASSWORD);
  });

  it.each(outputs)('project account create --output %s', async output => {
    const { credentialsPath, passwordFile } = makeCreds();
    const { deps, all } = capture();
    const body = accountCreateBodyOf('admin', {
      env: 'demo',
      username: 'qa@example.com',
      passwordFile,
    });
    expect(body.password).toBe(FIXTURE_PASSWORD);
    await runAccountCreate(
      { profile: 'default', output, debug: true, projectId: 'proj_1', body },
      { credentialsPath, fetchImpl: fetchReturning(ACCOUNT_RESPONSE), ...deps },
    );
    expect(all()).not.toContain(FIXTURE_PASSWORD);
  });

  it.each(outputs)('project account update --output %s', async output => {
    const { credentialsPath, passwordFile } = makeCreds();
    const { deps, all } = capture();
    const body = accountUpdateBodyOf({ env: 'demo', passwordFile });
    expect(body.password).toBe(FIXTURE_PASSWORD);
    await runAccountUpdate(
      { profile: 'default', output, debug: true, projectId: 'proj_1', name: 'admin', body },
      { credentialsPath, fetchImpl: fetchReturning(ACCOUNT_RESPONSE), ...deps },
    );
    expect(all()).not.toContain(FIXTURE_PASSWORD);
  });

  // NOTE on scope: these commands never print or catch a thrown
  // ApiError themselves — a server error just rejects the returned promise
  // for the CLI's top-level handler (`index.ts`) to render. So a server
  // that echoed the password back in an error envelope's `details` would
  // not appear in THIS sweep's stdout/stderr capture regardless of
  // redaction, and a test claiming to cover that here would be vacuous.
  // That end-to-end scenario (server echo -> `index.ts`'s JSON envelope)
  // is covered instead by `index.spec.ts`'s "error envelope redacts nested
  // secrets" and `errors.test.ts`'s ApiError-construction-time redaction
  // test, both proven red/green against a real mutation.
});
