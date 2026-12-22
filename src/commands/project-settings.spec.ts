import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/errors.js';
import {
  parseSettingKey,
  runSettingsGet,
  runSettingsSet,
  runSettingsUnset,
  settingsPatchOf,
  type CliProjectSettings,
} from './project-settings.js';

const SETTINGS: CliProjectSettings = {
  projectId: 'proj_1',
  type: 'frontend',
  instruction: 'Never place a real order.\nSkip the admin area.',
  loginOnce: { enabled: true, locked: false },
  device: {
    platform: 'desktop',
    viewport: { width: 1440, height: 900 },
    screen: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  },
};

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function setup(respond: () => { status?: number; body: unknown } = () => ({ body: SETTINGS })) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-settings-'));
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- create the fixture directory this test just made with mkdtempSync(), never user input
  mkdirSync(dir, { recursive: true });
  const credentialsPath = join(dir, 'credentials');
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- credentials fixture inside this test's own mkdtempSync() dir, never user input
  writeFileSync(
    credentialsPath,
    '[default]\napi_url = http://localhost:13501\napi_key = sk-user-test\n',
    { mode: 0o600 },
  );
  const calls: Call[] = [];
  const out: string[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({
      method: init.method ?? 'GET',
      url: String(input),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const { status = 200, body } = respond();
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  const deps = {
    credentialsPath,
    fetchImpl,
    stdout: (line: string) => out.push(line),
    stderr: () => {},
  };
  const opts = (output: 'text' | 'json' = 'text') => ({
    profile: 'default',
    output,
    debug: false,
    verbose: false,
    projectId: 'proj_1',
  });
  return { dir, calls, out, deps, opts };
}

describe('project settings get', () => {
  it('prints every setting, and the server response unchanged in JSON', async () => {
    const { calls, out, deps, opts } = setup();
    await runSettingsGet(opts(), deps);
    await runSettingsGet(opts('json'), deps);
    expect(calls[0]).toMatchObject({ method: 'GET' });
    expect(calls[0]!.url).toContain('/projects/proj_1/settings');
    expect(out[0]).toBe(
      'instruction:\n  Never place a real order.\n  Skip the admin area.\n' +
        'login-once:  on\n' +
        'device:      desktop 1440x900',
    );
    expect(JSON.parse(out[1]!)).toEqual(SETTINGS);
  });

  it('prints one setting as its value alone', async () => {
    const { out, deps, opts } = setup();
    await runSettingsGet({ ...opts(), key: 'instruction' }, deps);
    await runSettingsGet({ ...opts(), key: 'login-once' }, deps);
    await runSettingsGet({ ...opts('json'), key: 'device' }, deps);
    expect(out[0]).toBe(SETTINGS.instruction);
    expect(out[1]).toBe('on');
    expect(JSON.parse(out[2]!)).toEqual({ projectId: 'proj_1', device: SETTINGS.device });
  });

  it('leaves the browser settings out for a backend project and refuses to read one', async () => {
    const backend = {
      ...SETTINGS,
      type: 'backend',
      instruction: null,
      loginOnce: null,
      device: null,
    };
    const { out, deps, opts } = setup(() => ({ body: backend }));
    await runSettingsGet(opts(), deps);
    expect(out[0]).toBe('instruction: (not set)');
    await expect(runSettingsGet({ ...opts(), key: 'device' }, deps)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('says a login-once that an environment forces on cannot be turned off', async () => {
    const { out, deps, opts } = setup(() => ({
      body: { ...SETTINGS, loginOnce: { enabled: true, locked: true } },
    }));
    await runSettingsGet(opts(), deps);
    expect(out[0]).toContain(
      'login-once:  on (always: an environment signs in with a one-time code)',
    );
  });

  it('is UNSUPPORTED against a server without the route', async () => {
    const { deps, opts } = setup(() => ({
      status: 404,
      body: { error: { code: 'NOT_FOUND', message: 'Cannot GET', details: {} } },
    }));
    await expect(runSettingsGet(opts(), deps)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});

describe('project settings set', () => {
  it('builds the change from the options given and no other key', () => {
    expect(settingsPatchOf({ loginOnce: 'off' })).toEqual({ loginOnce: false });
    expect(
      settingsPatchOf({ instruction: ' Use the guest account. ', device: 'iphone-16' }),
    ).toEqual({
      instruction: 'Use the guest account.',
      device: {
        platform: 'iphone',
        viewport: { width: 393, height: 659 },
        screen: { width: 393, height: 852 },
        deviceScaleFactor: 3,
      },
    });
  });

  it('reads the instructions from a file', () => {
    const { dir } = setup();
    const path = join(dir, 'rules.md');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- instructions fixture inside this test's own mkdtempSync() dir, never user input
    writeFileSync(path, 'Line one.\nLine two.\n');
    expect(settingsPatchOf({ instructionFile: path })).toEqual({
      instruction: 'Line one.\nLine two.',
    });
  });

  it.each([
    [{}],
    [{ instruction: '  ' }],
    [{ instruction: 'a', instructionFile: 'b' }],
    [{ loginOnce: 'yes' }],
    [{ device: 'iphone-99' }],
  ])('refuses %j before any request', flags => {
    expect(() => settingsPatchOf(flags)).toThrow(ApiError);
  });

  it('sends the change as one PATCH and prints the settings it returns', async () => {
    const { calls, out, deps, opts } = setup();
    await runSettingsSet({ ...opts(), patch: { loginOnce: true } }, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'PATCH', body: { loginOnce: true } });
    expect(out[0]).toContain('login-once:  on');
  });
});

describe('project settings unset', () => {
  it('sends each key back to its default in one PATCH', async () => {
    const { calls, deps, opts } = setup();
    await runSettingsUnset({ ...opts(), keys: ['instruction', 'login-once', 'device'] }, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ instruction: null, loginOnce: false, device: null });
  });

  it('refuses a key that is not a setting', () => {
    expect(parseSettingKey('Device')).toBe('device');
    expect(() => parseSettingKey('viewport')).toThrow(ApiError);
  });
});
