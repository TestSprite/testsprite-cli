import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  assertValidApiKeyHeaderValue,
  assertValidEndpointUrl,
  createHttpClientFactory,
  formatDebug,
  makeHttpClient,
  parseRequestTimeoutFlag,
  resolveRequestTimeoutMs,
} from './client-factory.js';
import {
  REQUEST_TIMEOUT_DEFAULT_MS,
  REQUEST_TIMEOUT_MAX_MS,
  REQUEST_TIMEOUT_MIN_MS,
  type DebugEvent,
} from './http.js';
import { ApiError } from './errors.js';
import { ShutdownController, globalShutdown } from './interrupt.js';

// Shared "no such credentials file" fixture, reused across every test below
// that needs a credentialsPath but never actually reads it (an env-supplied
// API key short-circuits the file read first). A single
// mkdtempSync-created directory, cleaned up once the file's tests finish,
// keeps the fixture out of a predictable shared /tmp path.
const NO_CREDS_DIR = mkdtempSync(join(tmpdir(), 'cli-client-factory-no-creds-'));
const NO_CREDS_PATH = join(NO_CREDS_DIR, 'testsprite-cli-test-no-such-file-1234.ini');
afterAll(() => {
  rmSync(NO_CREDS_DIR, { recursive: true, force: true });
});

const KEY_ENV = { TESTSPRITE_API_KEY: 'sk-user-test' } as NodeJS.ProcessEnv;
const okFetch = (async () => new Response('{"ok":true}', { status: 200 })) as typeof fetch;

describe('request tracking', () => {
  const opts = { profile: 'default', output: 'json' as const, debug: false };
  const env = KEY_ENV;

  it('forwards an injected shutdown handle through the client factory', async () => {
    const shutdown = new ShutdownController();
    const tracking = vi.spyOn(shutdown, 'runCriticalOperation');
    const client = createHttpClientFactory(opts, {
      env,
      credentialsPath: NO_CREDS_PATH,
      fetchImpl: async () => new Response('{"ok":true}', { status: 200 }),
      stderr: () => {},
      shutdown,
    })();

    expect(await client.get('/me')).toEqual({ ok: true });
    expect(tracking).toHaveBeenCalledTimes(1);
  });

  it('defaults to the process shutdown coordinator', async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
        }),
    ) as unknown as typeof fetch;
    const client = makeHttpClient(opts, {
      env,
      credentialsPath: NO_CREDS_PATH,
      fetchImpl,
      stderr: () => {},
    });

    const pending = client.get('/me');
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(globalShutdown.hasCriticalOperations).toBe(true);

    resolveFetch(new Response('{"ok":true}', { status: 200 }));
    expect(await pending).toEqual({ ok: true });
    expect(globalShutdown.hasCriticalOperations).toBe(false);
  });
});

describe('makeHttpClient — tracing', () => {
  it('debug lines carry an ISO 8601 timestamp (dogfood item 2)', async () => {
    const stderrLines: string[] = [];
    const client = makeHttpClient(
      { profile: 'default', output: 'json', debug: true },
      {
        env: KEY_ENV,
        credentialsPath: NO_CREDS_PATH,
        fetchImpl: okFetch,
        stderr: line => stderrLines.push(line),
      },
    );
    await client.get('/projects');
    const debug = stderrLines.filter(l => l.startsWith('[debug '));
    expect(debug.length).toBeGreaterThan(0);
    // Each line should match: [debug 2026-05-21T12:34:56.789Z] {...}
    for (const line of debug) {
      expect(line).toMatch(/^\[debug \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]/);
    }
  });

  it('debug log redacts authorization and nested secrets', () => {
    // `DebugEvent` carries no headers/body today (see `formatDebug`'s doc
    // comment) — this proves the forward-compatibility contract: if a future
    // debug event ever carried request/response context, a secret in it
    // could not leak through this formatter either.
    const event = {
      kind: 'response',
      method: 'GET',
      url: 'https://api.example.com/me',
      attempt: 1,
      status: 200,
      requestId: 'req_1',
      headers: { authorization: 'Bearer sk-user-should-not-leak', 'x-request-id': 'req_1' },
      nested: { apiKey: 'sk-should-not-leak-either' },
    } as unknown as DebugEvent;

    const line = formatDebug(event);
    expect(line).not.toContain('sk-user-should-not-leak');
    expect(line).not.toContain('sk-should-not-leak-either');
    expect(line).toContain('[REDACTED]');
    // Ordinary fields survive.
    expect(line).toContain('"x-request-id":"req_1"');
  });

  it('--verbose is accepted on a clean request', async () => {
    const stderrLines: string[] = [];
    const client = makeHttpClient(
      { profile: 'default', output: 'json', debug: false, verbose: true },
      {
        env: KEY_ENV,
        credentialsPath: NO_CREDS_PATH,
        fetchImpl: okFetch,
        stderr: line => stderrLines.push(line),
      },
    );
    await expect(client.get('/projects')).resolves.toEqual({ ok: true });
    // No transitions fire on a clean request.
    expect(stderrLines).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resolveRequestTimeoutMs — flag / env / default precedence
// ---------------------------------------------------------------------------

describe('resolveRequestTimeoutMs', () => {
  it('returns the default when no flag or env var is set', () => {
    expect(resolveRequestTimeoutMs({}, {})).toBe(REQUEST_TIMEOUT_DEFAULT_MS);
  });

  it('flag (requestTimeoutMs) takes precedence over env var', () => {
    expect(
      resolveRequestTimeoutMs(
        { requestTimeoutMs: 30_000 }, // 30s
        { TESTSPRITE_REQUEST_TIMEOUT_MS: '60000' }, // 60s
      ),
    ).toBe(30_000);
  });

  it('env var is used when flag is absent', () => {
    expect(resolveRequestTimeoutMs({}, { TESTSPRITE_REQUEST_TIMEOUT_MS: '45000' })).toBe(45_000);
  });

  it('clamps values below the minimum to REQUEST_TIMEOUT_MIN_MS', () => {
    expect(
      resolveRequestTimeoutMs({ requestTimeoutMs: 100 }, {}), // 100ms < 1s min
    ).toBe(REQUEST_TIMEOUT_MIN_MS);
  });

  it('clamps values above the maximum to REQUEST_TIMEOUT_MAX_MS', () => {
    expect(resolveRequestTimeoutMs({ requestTimeoutMs: 999_999_999 }, {})).toBe(
      REQUEST_TIMEOUT_MAX_MS,
    );
  });

  it('ignores a non-numeric TESTSPRITE_REQUEST_TIMEOUT_MS env var', () => {
    expect(resolveRequestTimeoutMs({}, { TESTSPRITE_REQUEST_TIMEOUT_MS: 'not-a-number' })).toBe(
      REQUEST_TIMEOUT_DEFAULT_MS,
    );
  });

  it('ignores a zero or negative TESTSPRITE_REQUEST_TIMEOUT_MS env var', () => {
    expect(resolveRequestTimeoutMs({}, { TESTSPRITE_REQUEST_TIMEOUT_MS: '0' })).toBe(
      REQUEST_TIMEOUT_DEFAULT_MS,
    );
    expect(resolveRequestTimeoutMs({}, { TESTSPRITE_REQUEST_TIMEOUT_MS: '-100' })).toBe(
      REQUEST_TIMEOUT_DEFAULT_MS,
    );
  });

  it('accepts a valid env var within range', () => {
    expect(resolveRequestTimeoutMs({}, { TESTSPRITE_REQUEST_TIMEOUT_MS: '5000' })).toBe(5_000);
  });
});

// ---------------------------------------------------------------------------
// parseRequestTimeoutFlag — strict flag parsing (seconds → ms)
// ---------------------------------------------------------------------------

describe('parseRequestTimeoutFlag', () => {
  it('returns undefined when the flag is omitted (factory falls back to env/default)', () => {
    expect(parseRequestTimeoutFlag(undefined)).toBeUndefined();
  });

  it('converts a positive number of seconds to milliseconds', () => {
    expect(parseRequestTimeoutFlag('30')).toBe(30_000);
    expect(parseRequestTimeoutFlag('1')).toBe(1_000);
    expect(parseRequestTimeoutFlag('2.5')).toBe(2_500);
  });

  it('does NOT reject positive out-of-range values — resolveRequestTimeoutMs clamps them', () => {
    // 700s is above the 600s cap, but parsing succeeds; the clamp lives in
    // resolveRequestTimeoutMs so a large script-supplied value still works.
    expect(parseRequestTimeoutFlag('700')).toBe(700_000);
  });

  it.each(['abc', '30s', '0', '-5', 'NaN', 'Infinity', ''])(
    'throws a VALIDATION_ERROR (exit 5) on the invalid flag value %j',
    bad => {
      let caught: unknown;
      try {
        parseRequestTimeoutFlag(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.code).toBe('VALIDATION_ERROR');
      expect(apiErr.exitCode).toBe(5);
      expect(apiErr.nextAction).toContain('request-timeout');
    },
  );
});

// ---------------------------------------------------------------------------
// makeHttpClient — requestTimeoutMs propagation
// ---------------------------------------------------------------------------

describe('makeHttpClient — requestTimeoutMs propagation', () => {
  it('passes requestTimeoutMs from flag to the HttpClient', () => {
    const client = makeHttpClient(
      { profile: 'default', output: 'json', debug: false, requestTimeoutMs: 30_000 },
      { env: KEY_ENV, credentialsPath: NO_CREDS_PATH, stderr: () => {} },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).requestTimeoutMs).toBe(30_000);
  });

  it('resolves requestTimeoutMs from env var when flag is not set', () => {
    const client = makeHttpClient(
      { profile: 'default', output: 'json', debug: false },
      {
        env: { ...KEY_ENV, TESTSPRITE_REQUEST_TIMEOUT_MS: '10000' } as NodeJS.ProcessEnv,
        credentialsPath: NO_CREDS_PATH,
        stderr: () => {},
      },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).requestTimeoutMs).toBe(10_000);
  });

  it('falls back to REQUEST_TIMEOUT_DEFAULT_MS when neither flag nor env is set', () => {
    const client = makeHttpClient(
      { profile: 'default', output: 'json', debug: false },
      { env: KEY_ENV, credentialsPath: NO_CREDS_PATH, stderr: () => {} },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).requestTimeoutMs).toBe(REQUEST_TIMEOUT_DEFAULT_MS);
  });
});

describe('makeHttpClient — credentials', () => {
  it('throws AUTH_REQUIRED when no credentials are configured', () => {
    expect(() =>
      makeHttpClient(
        { profile: 'default', output: 'json', debug: false },
        {
          env: {} as NodeJS.ProcessEnv,
          credentialsPath: NO_CREDS_PATH,
        },
      ),
    ).toThrow(/authentication is required/i);
  });
});

// ---------------------------------------------------------------------------
// assertValidEndpointUrl — endpoint syntax guard (NOT an SSRF guard)
// ---------------------------------------------------------------------------

describe('makeHttpClient - API key validation', () => {
  it.each([
    ['newline', 'sk-user-abc\ndef'],
    ['carriage return', 'sk-user-abc\rdef'],
    ['smart dash', 'sk-user-abc\u2013def'],
    ['smart quote', 'sk-user-\u201cabc\u201d'],
    ['emoji', 'sk-user-abc\u{1f600}'],
  ])('rejects a malformed configured API key with %s before fetch/retry', (_label, apiKey) => {
    const fetchImpl = vi.fn();
    let caught: unknown;
    try {
      makeHttpClient(
        { profile: 'default', output: 'json', debug: false },
        {
          env: { TESTSPRITE_API_KEY: apiKey } as NodeJS.ProcessEnv,
          credentialsPath: NO_CREDS_PATH,
          fetchImpl,
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(caught).toBeInstanceOf(ApiError);
    const apiErr = caught as ApiError;
    expect(apiErr.code).toBe('VALIDATION_ERROR');
    expect(apiErr.exitCode).toBe(5);
    expect(apiErr.nextAction).toContain('api-key');
  });

  it.each([
    ['legacy key', 'sk-user-abcdef123'],
    // Constructed, not literal token-shaped strings — keeps secret scanners quiet.
    ['membership key', `sk-member-${'A'.repeat(43)}`],
    ['pre-rename membership key', `tsp_u_${'A'.repeat(43)}`],
  ])('accepts a well-formed TestSprite key (%s)', (_label, apiKey) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    expect(() =>
      makeHttpClient(
        { profile: 'default', output: 'json', debug: false },
        {
          env: { TESTSPRITE_API_KEY: apiKey } as NodeJS.ProcessEnv,
          credentialsPath: NO_CREDS_PATH,
          fetchImpl,
        },
      ),
    ).not.toThrow();
  });

  it.each([
    ['no recognized prefix', 'not-a-valid-key-format!!'],
    ['prefix only, empty body', 'sk-user-'],
    ['membership prefix only, empty body', 'sk-member-'],
    ['org prefix only, empty body', 'tsp_'],
    ['wrong prefix', 'pk-user-abcdef'],
    // `sk-` alone is not a family — it must not be treated as a valid prefix.
    ['bare sk- prefix', 'sk-abcdef123'],
  ])(
    'rejects a header-legal key with a bad TestSprite format (%s) before any network call',
    (_label, apiKey) => {
      const fetchImpl = vi.fn();
      let caught: unknown;
      try {
        makeHttpClient(
          { profile: 'default', output: 'json', debug: false },
          {
            env: { TESTSPRITE_API_KEY: apiKey } as NodeJS.ProcessEnv,
            credentialsPath: NO_CREDS_PATH,
            fetchImpl,
          },
        );
      } catch (err) {
        caught = err;
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.code).toBe('VALIDATION_ERROR');
      expect(apiErr.exitCode).toBe(5);
      expect(apiErr.nextAction).toContain('api-key');
    },
  );

  it('treats a whitespace-only TESTSPRITE_API_KEY env var as unset (AUTH_REQUIRED)', () => {
    const fetchImpl = vi.fn();
    let caught: unknown;
    try {
      makeHttpClient(
        { profile: 'default', output: 'json', debug: false },
        {
          env: { TESTSPRITE_API_KEY: '   ' } as NodeJS.ProcessEnv,
          credentialsPath: NO_CREDS_PATH,
          fetchImpl,
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe('AUTH_REQUIRED');
  });
});

describe('assertValidApiKeyHeaderValue', () => {
  it('accepts a normal ASCII API key value', () => {
    expect(() => assertValidApiKeyHeaderValue('sk-user-abc-def_123')).not.toThrow();
  });

  it('throws a VALIDATION_ERROR (exit 5) for a key that cannot be sent as x-api-key', () => {
    let caught: unknown;
    try {
      assertValidApiKeyHeaderValue('sk-user-abc\u2013def');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiErr = caught as ApiError;
    expect(apiErr.code).toBe('VALIDATION_ERROR');
    expect(apiErr.exitCode).toBe(5);
    expect(apiErr.nextAction).toContain('api-key');
  });
});

describe('assertValidEndpointUrl', () => {
  it('accepts http(s) URLs, including private / localhost hosts (self-hosted, dev, mock)', () => {
    for (const url of [
      'https://api.testsprite.com',
      'http://localhost:3000',
      'http://127.0.0.1:8787',
      'https://testsprite.internal.example.com/api/cli/v1',
    ]) {
      expect(() => assertValidEndpointUrl(url)).not.toThrow();
    }
  });

  it('rejects an unparseable URL with a VALIDATION_ERROR (exit 5)', () => {
    let caught: unknown;
    try {
      assertValidEndpointUrl('not a url');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiErr = caught as ApiError;
    expect(apiErr.code).toBe('VALIDATION_ERROR');
    expect(apiErr.exitCode).toBe(5);
    expect(apiErr.nextAction).toContain('endpoint-url');
  });

  it('rejects a missing scheme (parses as a bogus scheme) and a non-http(s) scheme', () => {
    // `new URL('localhost:3000')` does not throw — it parses with protocol
    // `localhost:`. Without the scheme check this would sail through and later
    // fail as a retried "fetch failed".
    for (const url of ['localhost:3000', 'ftp://example.com', 'file:///etc/hosts']) {
      let caught: unknown;
      try {
        assertValidEndpointUrl(url);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).code).toBe('VALIDATION_ERROR');
      expect((caught as ApiError).exitCode).toBe(5);
    }
  });
});

describe('makeHttpClient — endpoint validation', () => {
  it('rejects a malformed endpoint before the auth check on the real path', () => {
    // No API key is configured, but the malformed endpoint is reported first
    // (a deterministic config error) — exit 5, not exit 3.
    let caught: unknown;
    try {
      makeHttpClient(
        { profile: 'default', output: 'json', debug: false, endpointUrl: 'nope' },
        { env: {} as NodeJS.ProcessEnv, credentialsPath: NO_CREDS_PATH, stderr: () => {} },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe('VALIDATION_ERROR');
    expect((caught as ApiError).exitCode).toBe(5);
  });
});
