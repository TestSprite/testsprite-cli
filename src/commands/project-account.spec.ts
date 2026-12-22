/**
 * Unit tests for `project account <verb>`.
 *
 * All HTTP is mocked. Each verb is checked for its request (method, path,
 * body) and for the options it refuses before any request is sent. A password
 * must never reach stdout or stderr.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createProjectCommand } from './project.js';
import {
  createProjectAccountCommand,
  runAccountDelete,
  runAccountList,
  runAccountRename,
  runAccountUpdate,
  accountUpdateBodyOf,
  type CliProjectAccount,
} from './project-account.js';

type FetchInput = Parameters<typeof globalThis.fetch>[0];

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function makeFetch(
  calls: Call[],
  handler: (call: Call) => { status?: number; body: unknown },
): typeof globalThis.fetch {
  return (async (input: FetchInput, init: RequestInit = {}) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as { url: string }).url;
    const call: Call = {
      method: (init.method ?? 'GET').toUpperCase(),
      url,
      body:
        init.body === undefined || init.body === null ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(call);
    const { status = 200, body } = handler(call);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
}

function makeCreds() {
  const dir = mkdtempSync(join(tmpdir(), 'cli-proj-account-'));
  const credentialsPath = join(dir, 'credentials');
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- writes into this test's own mkdtempSync temp dir, never user input.
  mkdirSync(dir, { recursive: true });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- writes into this test's own mkdtempSync temp dir, never user input.
  writeFileSync(
    credentialsPath,
    '[default]\napi_url = http://localhost:13504\napi_key = sk-user-test\n',
    { mode: 0o600 },
  );
  return { credentialsPath, dir };
}

function passwordFile(dir: string): string {
  const path = join(dir, 'pw.txt');
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- writes into this test's own mkdtempSync temp dir, never user input.
  writeFileSync(path, `${SECRET}\n`, { mode: 0o600 });
  return path;
}

const PROJECT_ID = '22c810b0-f34c-42c0-b372-af6f4e1c4fc7';
const ACCOUNTS_URL = `http://localhost:13504/api/cli/v1/projects/${PROJECT_ID}/accounts`;
const SECRET = 'hunter2-DO-NOT-PRINT';

const COMMON = {
  profile: 'default',
  output: 'json' as const,
  debug: false,
  verbose: false,
};

const MAIN: CliProjectAccount = {
  name: 'main',
  testCount: 0,
  environments: [
    {
      environment: 'production',
      signIn: 'account',
      description: null,
      username: 'qa@example.com',
      newAccountPerRun: false,
    },
    {
      environment: 'staging',
      signIn: 'otp',
      description: null,
      username: 'qa-inbox@example.com',
      newAccountPerRun: false,
    },
  ],
};

const ADMIN: CliProjectAccount = {
  name: 'admin',
  testCount: 3,
  environments: [
    {
      environment: 'production',
      signIn: 'manual',
      description: 'Sees every page',
      username: null,
      newAccountPerRun: false,
      session: { state: 'never', capturedAt: null, expiresAt: null, ttlSeconds: 86400 },
    },
  ],
};

/** Drives the command as a user would, and collects what it sent and printed. */
async function run(
  argv: string[],
  handler: Parameters<typeof makeFetch>[1],
  prepare?: (dir: string) => string[],
) {
  const { credentialsPath, dir } = makeCreds();
  const calls: Call[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const command = createProjectAccountCommand({
    credentialsPath,
    fetchImpl: makeFetch(calls, handler),
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  });
  const result = await command
    .parseAsync([...argv, '--project', PROJECT_ID, ...(prepare?.(dir) ?? [])], { from: 'user' })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  return { calls, stdout: stdout.join('\n'), stderr: stderr.join('\n'), error: result };
}

describe('project account — command surface', () => {
  it('is attached under `project` with the account verbs', () => {
    const account = createProjectCommand().commands.find(c => c.name() === 'account');
    expect(account?.commands.map(c => c.name()).sort()).toEqual([
      'create',
      'delete',
      'list',
      'rename',
      'update',
    ]);
  });

  it('takes a password from a file only, and has no preview', () => {
    const account = createProjectAccountCommand();
    for (const verb of ['create', 'update']) {
      const longs = account.commands.find(c => c.name() === verb)!.options.map(o => o.long);
      expect(longs).toContain('--password-file');
      expect(longs).not.toContain('--password');
    }
    const del = account.commands.find(c => c.name() === 'delete')!.options.map(o => o.long);
    expect(del).toEqual(expect.arrayContaining(['--env', '--confirm']));
    expect(del).not.toContain('--dry-run');
  });
});

describe('project account list', () => {
  it('prints the server response unchanged as JSON', async () => {
    const { credentialsPath } = makeCreds();
    const calls: Call[] = [];
    const stdout: string[] = [];
    const response = { accounts: [MAIN, ADMIN] };
    const res = await runAccountList(
      { ...COMMON, projectId: PROJECT_ID },
      {
        credentialsPath,
        fetchImpl: makeFetch(calls, () => ({ body: response })),
        stdout: line => stdout.push(line),
      },
    );
    expect(calls).toEqual([{ method: 'GET', url: ACCOUNTS_URL, body: undefined }]);
    expect(res).toEqual(response);
    expect(JSON.parse(stdout.join('\n'))).toEqual(response);
  });

  it('prints one row per account and environment that has it, and nothing else', async () => {
    const { stdout } = await run(['list'], () => ({ body: { accounts: [MAIN, ADMIN] } }));
    const lines = stdout.split('\n');
    expect(lines[0]).toMatch(/^ACCOUNT\s+ENV\s+SIGN-IN\s+USERNAME$/);
    expect(lines[1]).toMatch(/^main\s+production\s+account\s+qa@example\.com$/);
    expect(lines[2]).toMatch(/^main\s+staging\s+otp\s+qa-inbox@example\.com$/);
    expect(lines[3]).toMatch(/^admin\s+production\s+manual \(not logged in\)\s+—$/);
    expect(lines).toHaveLength(4);
  });

  it('shows an account that is signed up for each run as such, without its stored username', async () => {
    const perRun: CliProjectAccount = {
      ...MAIN,
      environments: [{ ...MAIN.environments[0]!, newAccountPerRun: true }],
    };
    const { stdout } = await run(['list'], () => ({ body: { accounts: [perRun] } }));
    expect(stdout).toMatch(/main\s+production\s+new account per run\s+—/);
    expect(stdout).not.toContain('qa@example.com');
  });

  it('leaves a missing project as not found', async () => {
    const { error } = await run(['list'], () => ({
      status: 404,
      body: {
        error: {
          code: 'NOT_FOUND',
          message: 'x',
          nextAction: 'x',
          requestId: 'r',
          details: { resource: 'project' },
        },
      },
    }));
    expect(error).toMatchObject({ code: 'NOT_FOUND', exitCode: 4 });
  });
});

describe('project account create', () => {
  it('sends the username and the password read from the file, and prints neither secret', async () => {
    const created = { account: ADMIN, created: true, nextAction: null };
    const { calls, stdout, stderr, error } = await run(
      ['create', 'admin', '--env', 'production', '--username', 'admin@example.com'],
      () => ({ body: created }),
      dir => ['--password-file', passwordFile(dir), '--description', 'Sees every page'],
    );
    expect(error).toBeUndefined();
    expect(calls).toEqual([
      {
        method: 'POST',
        url: ACCOUNTS_URL,
        body: {
          name: 'admin',
          environment: 'production',
          username: 'admin@example.com',
          password: SECRET,
          description: 'Sees every page',
        },
      },
    ]);
    expect(stdout).toMatch(/admin\s+production\s+manual/);
    expect(stdout).toContain('3 tests name admin.');
    expect(stdout + stderr).not.toContain(SECRET);
  });

  it('asks for a one-time code by email unless channels are given', async () => {
    const { calls } = await run(['create', 'main', '--env', 'staging', '--sign-in', 'otp'], () => ({
      body: { account: MAIN, created: true, nextAction: null },
    }));
    expect(calls[0]!.body).toEqual({
      name: 'main',
      environment: 'staging',
      signIn: 'otp',
      otpChannels: ['email'],
    });
  });

  it('prints the next step of a saved login on stderr', async () => {
    const { calls, stderr } = await run(
      ['create', 'admin', '--env', 'production', '--sign-in', 'sso', '--session-ttl', 'never'],
      () => ({
        body: {
          account: ADMIN,
          created: true,
          nextAction: 'Open <link> in a browser and log in once.',
        },
      }),
    );
    expect(calls[0]!.body).toEqual({
      name: 'admin',
      environment: 'production',
      signIn: 'manual',
      sessionReuseTtlSeconds: -1,
    });
    expect(stderr).toContain('Open <link> in a browser and log in once.');
  });

  it.each([
    [['create', 'admin', '--username', 'a'], '--env is required'],
    [['create', 'admin', '--env', 'staging'], '--username is required'],
    [['create', 'admin', '--env', 'staging', '--username', 'a'], '--password-file is required'],
    [['create', 'admin', '--env', 'staging', '--sign-in', 'public'], 'account delete admin'],
    [
      ['create', 'admin', '--env', 'staging', '--sign-in', 'manual', '--username', 'a'],
      '--username is not valid with --sign-in manual',
    ],
    [
      ['create', 'admin', '--env', 'staging', '--sign-in', 'otp', '--session-ttl', '60'],
      '--session-ttl is only valid with --sign-in manual',
    ],
    [
      ['create', 'admin', '--env', 'staging', '--sign-in', 'manual', '--otp-channel', 'email'],
      '--otp-channel is only valid with --sign-in otp',
    ],
    [
      ['create', 'main', '--env', 'staging', '--sign-in', 'otp', '--otp-channel', 'fax'],
      '--otp-channel accepts email and sms only',
    ],
    [['create', '..', '--env', 'staging', '--sign-in', 'manual'], 'must not be "." or ".."'],
  ])('refuses %j before any request', async (argv, said) => {
    const { calls, error } = await run(argv, () => ({ body: {} }));
    expect(calls).toEqual([]);
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 5 });
    expect((error as { nextAction: string }).nextAction).toContain(said);
  });
});

describe('project account update', () => {
  it('sends only the options given, to the account by name', async () => {
    const { credentialsPath } = makeCreds();
    const calls: Call[] = [];
    await runAccountUpdate(
      {
        ...COMMON,
        projectId: PROJECT_ID,
        name: 'qa lead',
        body: accountUpdateBodyOf({ env: 'staging', sessionTtl: '3600', description: '' }),
      },
      {
        credentialsPath,
        fetchImpl: makeFetch(calls, () => ({ body: { account: ADMIN } })),
        stdout: () => {},
      },
    );
    expect(calls).toEqual([
      {
        method: 'PATCH',
        url: `${ACCOUNTS_URL}/qa%20lead`,
        body: { environment: 'staging', sessionReuseTtlSeconds: 3600, description: '' },
      },
    ]);
  });

  it('sends a new username together with its password', async () => {
    const { calls, stdout, stderr } = await run(
      ['update', 'admin', '--env', 'production', '--username', 'new@example.com'],
      () => ({ body: { account: ADMIN } }),
      dir => ['--password-file', passwordFile(dir)],
    );
    expect(calls[0]!.body).toEqual({
      environment: 'production',
      username: 'new@example.com',
      password: SECRET,
    });
    expect(stdout + stderr).not.toContain(SECRET);
  });

  it.each([
    [['update', 'admin', '--env', 'staging'], 'Pass at least one of'],
    [['update', 'admin', '--description', 'x'], '--env is required'],
    [
      ['update', 'admin', '--env', 'staging', '--username', 'a'],
      '--username needs --password-file',
    ],
    [['update', 'admin', '--env', 'staging', '--session-ttl', '0'], '--session-ttl must be'],
  ])('refuses %j before any request', async (argv, said) => {
    const { calls, error } = await run(argv, () => ({ body: {} }));
    expect(calls).toEqual([]);
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 5 });
    expect((error as { nextAction: string }).nextAction).toContain(said);
  });
});

describe('project account rename', () => {
  it('posts the new name and reports how many tests follow', async () => {
    const { credentialsPath } = makeCreds();
    const calls: Call[] = [];
    const stdout: string[] = [];
    await runAccountRename(
      { ...COMMON, output: 'text', projectId: PROJECT_ID, name: 'admin', to: 'owner' },
      {
        credentialsPath,
        fetchImpl: makeFetch(calls, () => ({
          body: {
            account: { ...ADMIN, name: 'owner' },
            renamedTests: 3,
            renamedIn: ['production'],
          },
        })),
        stdout: line => stdout.push(line),
      },
    );
    expect(calls).toEqual([
      { method: 'POST', url: `${ACCOUNTS_URL}/admin/rename`, body: { to: 'owner' } },
    ]);
    expect(stdout.join('\n')).toContain('renamed: admin → owner (3 tests now name it)');
  });
});

describe('project account delete', () => {
  it('requires --confirm and otherwise sends nothing', async () => {
    const { calls, error } = await run(['delete', 'admin'], () => ({ body: {} }));
    expect(calls).toEqual([]);
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 5 });
    expect((error as { nextAction: string }).nextAction).toContain('project account list');
  });

  it('deletes from one environment with --env', async () => {
    const { calls, stdout } = await run(
      ['delete', 'main', '--env', 'staging', '--confirm'],
      () => ({ body: { deleted: true, account: 'main', environments: ['staging'] } }),
    );
    expect(calls).toEqual([
      { method: 'DELETE', url: `${ACCOUNTS_URL}/main?environment=staging`, body: undefined },
    ]);
    expect(stdout).toBe('deleted: main (staging)');
  });

  it('deletes from every environment without --env', async () => {
    const { credentialsPath } = makeCreds();
    const calls: Call[] = [];
    const res = await runAccountDelete(
      { ...COMMON, projectId: PROJECT_ID, name: 'admin', confirm: true },
      {
        credentialsPath,
        fetchImpl: makeFetch(calls, () => ({
          body: { deleted: true, account: 'admin', environments: ['production', 'staging'] },
        })),
        stdout: () => {},
      },
    );
    expect(calls).toEqual([{ method: 'DELETE', url: `${ACCOUNTS_URL}/admin`, body: undefined }]);
    expect(res.environments).toEqual(['production', 'staging']);
  });

  it("passes the server's refusal through", async () => {
    const { error } = await run(['delete', 'main', '--confirm'], () => ({
      status: 412,
      body: {
        error: {
          code: 'PRECONDITION_FAILED',
          message: 'Tests that name no account run as main.',
          nextAction: 'testsprite project account delete main --env <name> --confirm',
          requestId: 'r',
          details: { reason: 'account-runs-unnamed-tests' },
        },
      },
    }));
    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      exitCode: 6,
      nextAction: 'testsprite project account delete main --env <name> --confirm',
    });
  });
});
