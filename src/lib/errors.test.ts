import { describe, expect, it, vi } from 'vitest';
import { classifyBillingRefusal } from './billing-refusal.js';
import {
  ApiError,
  CLIError,
  ERROR_CODES,
  InterruptError,
  NotImplementedError,
  RequestTimeoutError,
  TransportError,
  exitCodeFor,
  extractNodeErrorCode,
  writeOutcomeUnknown,
  isAuthCode,
  isErrorCode,
  localValidationError,
} from './errors.js';

describe('CLIError', () => {
  it('defaults to exit code 1', () => {
    const err = new CLIError('boom');
    expect(err.exitCode).toBe(1);
    expect(err.message).toBe('boom');
    expect(err.name).toBe('CLIError');
    expect(err).toBeInstanceOf(Error);
  });

  it('accepts a custom exit code', () => {
    expect(new CLIError('boom', 42).exitCode).toBe(42);
  });

  // A bare CLIError (not ApiError/InterruptError/RequestTimeoutError)
  // previously had no `code` at all, so the telemetry fallback branch and the
  // `--output json` error envelope both had nothing to key on. Every CLIError
  // now carries a stable machine code, defaulting to the out-of-catalog
  // 'CLI_ERROR' bucket (same convention as InterruptError's 'INTERRUPTED' and
  // RequestTimeoutError's 'REQUEST_TIMEOUT' — deliberately not in ERROR_CODES,
  // since none of these are backend-issued codes).
  it('defaults `code` to CLI_ERROR', () => {
    const err = new CLIError('boom');
    expect(err.code).toBe('CLI_ERROR');
  });

  it('accepts a custom code as the third constructor argument', () => {
    const err = new CLIError('boom', 5, 'MY_CODE');
    expect(err.code).toBe('MY_CODE');
  });
});

describe('CLIError subclasses set a specific `code` (not the CLI_ERROR default)', () => {
  it('InterruptError.code is INTERRUPTED', () => {
    const err = new InterruptError('SIGINT');
    expect(err.code).toBe('INTERRUPTED');
  });

  it('RequestTimeoutError.code is REQUEST_TIMEOUT', () => {
    const err = new RequestTimeoutError(5_000);
    expect(err.code).toBe('REQUEST_TIMEOUT');
  });
});

// Regression pin (not a red/green TDD case — there is no unpatched behavior to
// contrast against once CLIError gains a base `code` field; this exists purely
// to lock in that ApiError's own `this.code = envelope.code` assignment keeps
// winning over whatever CLIError's constructor would have defaulted it to).
describe('ApiError.code overrides the CLIError base default', () => {
  it('is the envelope code, never the CLI_ERROR base default', () => {
    const err = ApiError.fromEnvelope({
      error: {
        code: 'NOT_FOUND',
        message: 'gone',
        nextAction: '',
        requestId: 'req_1',
        details: {},
      },
    });
    expect(err.code).toBe('NOT_FOUND');
    expect(err.code).not.toBe('CLI_ERROR');
  });
});

describe('extractNodeErrorCode', () => {
  it('returns the string `.code` off an arbitrary thrown object', () => {
    const err = Object.assign(new Error('no such file'), { code: 'ENOENT' });
    expect(extractNodeErrorCode(err)).toBe('ENOENT');
  });

  it('returns undefined when there is no `.code`', () => {
    expect(extractNodeErrorCode(new Error('plain'))).toBeUndefined();
  });

  it('returns undefined for non-string `.code` values', () => {
    expect(extractNodeErrorCode({ code: 42 })).toBeUndefined();
  });

  it('returns undefined for non-object thrown values', () => {
    expect(extractNodeErrorCode('a string was thrown')).toBeUndefined();
    expect(extractNodeErrorCode(null)).toBeUndefined();
    expect(extractNodeErrorCode(undefined)).toBeUndefined();
  });
});

describe('NotImplementedError', () => {
  it('mentions the command path and uses exit code 2', () => {
    const err = new NotImplementedError('project list');
    expect(err.message).toContain('project list');
    expect(err.exitCode).toBe(2);
    expect(err.name).toBe('NotImplementedError');
    expect(err).toBeInstanceOf(CLIError);
  });

  // Its own dedicated code instead of inheriting the generic CLIError
  // default — 'NOT_IMPLEMENTED' is a meaningful, already-known signal (this
  // command path isn't wired up yet), so falling back to 'CLI_ERROR' would
  // throw that information away.
  it('uses NOT_IMPLEMENTED, not the CLIError base default', () => {
    const err = new NotImplementedError('project list');
    expect(err.code).toBe('NOT_IMPLEMENTED');
    expect(err.code).not.toBe('CLI_ERROR');
  });
});

describe('isErrorCode', () => {
  it('accepts every catalog code', () => {
    for (const code of ERROR_CODES) expect(isErrorCode(code)).toBe(true);
  });

  it('rejects unknown values', () => {
    expect(isErrorCode('OOPSIE')).toBe(false);
    expect(isErrorCode(undefined)).toBe(false);
    expect(isErrorCode(42)).toBe(false);
  });
});

describe('exitCodeFor', () => {
  it.each([
    ['AUTH_REQUIRED', 3],
    ['AUTH_INVALID', 3],
    ['AUTH_FORBIDDEN', 3],
    ['NOT_FOUND', 4],
    ['VALIDATION_ERROR', 5],
    ['CONFLICT', 6],
    ['UNSUPPORTED', 7],
    ['UNAVAILABLE', 10],
    ['RATE_LIMITED', 11],
    ['INSUFFICIENT_CREDITS', 12],
    ['FEATURE_GATED', 13],
    ['CLIENT_TOO_OLD', 14],
    ['AMBIGUOUS_ORG', 6],
    ['INTERNAL', 1],
  ] as const)('%s → exit %d', (code, expected) => {
    expect(exitCodeFor(code)).toBe(expected);
  });
});

describe('isAuthCode', () => {
  it('is true exactly for the auth codes', () => {
    expect(isAuthCode('AUTH_REQUIRED')).toBe(true);
    expect(isAuthCode('AUTH_INVALID')).toBe(true);
    expect(isAuthCode('AUTH_FORBIDDEN')).toBe(true);
  });

  it('is false for non-auth and unknown codes (never calls exitCodeFor off-contract)', () => {
    expect(isAuthCode('NOT_FOUND')).toBe(false);
    expect(isAuthCode('RATE_LIMITED')).toBe(false);
    expect(isAuthCode('INTERNAL')).toBe(false);
    expect(isAuthCode('timeout')).toBe(false);
    expect(isAuthCode('NONSENSE_CODE')).toBe(false);
    expect(isAuthCode('')).toBe(false);
  });

  // The single-source guarantee: auth-ness is DERIVED from exitCodeFor (exit 3),
  // so the two can't drift. If a future AUTH_* code is given an exit-3 row it is
  // auth automatically; if a code is added to exit 3 it must be auth by intent.
  it('agrees with exitCodeFor for every ERROR_CODE (auth ⟺ exit 3)', () => {
    for (const code of ERROR_CODES) {
      expect(isAuthCode(code)).toBe(exitCodeFor(code) === 3);
    }
  });
});

describe('ApiError.fromEnvelope', () => {
  it('parses a well-formed envelope', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'AUTH_INVALID',
          message: 'Bad key.',
          nextAction: 'rotate',
          requestId: 'req_1',
          details: { reason: 'revoked' },
        },
      },
      401,
    );
    expect(err).toBeInstanceOf(CLIError);
    expect(err.code).toBe('AUTH_INVALID');
    expect(err.exitCode).toBe(3);
    expect(err.requestId).toBe('req_1');
    expect(err.nextAction).toBe('rotate');
    expect(err.details).toEqual({ reason: 'revoked' });
    expect(err.httpStatus).toBe(401);
  });

  it('falls back to INTERNAL for an unknown code', () => {
    const err = ApiError.fromEnvelope({
      error: { code: 'BIZARRE_NEW_CODE', message: 'eh', nextAction: '', requestId: 'r' },
    });
    expect(err.code).toBe('INTERNAL');
    expect(err.exitCode).toBe(1);
  });

  it('handles a malformed envelope', () => {
    const err = ApiError.fromEnvelope('not an object');
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toContain('malformed');
    expect(err.requestId).toBe('unknown');
  });

  it('accepts a flat envelope (no nested error)', () => {
    const err = ApiError.fromEnvelope({
      code: 'NOT_FOUND',
      message: 'gone',
      nextAction: '',
      requestId: 'r',
      details: {},
    });
    expect(err.code).toBe('NOT_FOUND');
  });

  it('redacts nested secrets from server-supplied details at construction', () => {
    const err = ApiError.fromEnvelope({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request.',
        nextAction: 'Fix it.',
        requestId: 'req_1',
        details: {
          // `field` names WHICH flag failed — must survive even though its
          // value happens to be the literal word "password".
          field: 'password',
          nested: { password: 'hunter2', apiKey: 'sk-should-not-leak' },
          list: [{ token: 'tok_abc' }, { authorization: 'Bearer xyz' }],
        },
      },
    });
    expect(err.details).toEqual({
      field: 'password',
      nested: { password: '[REDACTED]', apiKey: '[REDACTED]' },
      list: [{ token: '[REDACTED]' }, { authorization: '[REDACTED]' }],
    });
    expect(err.getDetail('nested')).toEqual({ password: '[REDACTED]', apiKey: '[REDACTED]' });
  });
});

describe('ApiError.authRequired', () => {
  it('returns a locally-fabricated AUTH_REQUIRED envelope', () => {
    const err = ApiError.authRequired();
    expect(err.code).toBe('AUTH_REQUIRED');
    expect(err.exitCode).toBe(3);
    expect(err.nextAction).toContain('testsprite setup');
  });

  it('P9 — nextAction mentions --from-env for non-interactive flows', () => {
    const err = ApiError.authRequired();
    expect(err.nextAction).toContain('--from-env');
    // Should guide users toward both interactive and non-interactive paths.
    expect(err.nextAction).toContain('TESTSPRITE_API_KEY');
  });
});

describe('ApiError.fromEnvelope status fallback', () => {
  it('maps a raw environment limit body to a feature gate', () => {
    const err = ApiError.fromEnvelope(
      {
        statusCode: 402,
        code: 'environment_limit_exceeded',
        message: 'Environment limit reached.',
        billingUrl: 'https://portal.example/dashboard-v3/o/org-1/settings/billing',
        orgId: 'org-1',
        plan: 'Free',
        feature: 'environment',
        requiredPlan: 'Standard',
        limit: 1,
        current: 1,
      },
      402,
      undefined,
      'https://dev-api.example',
    );
    expect(err.code).toBe('FEATURE_GATED');
    expect(err.exitCode).toBe(13);
    expect(err.details).toMatchObject({ reason: 'limit_exceeded', orgId: 'org-1', limit: 1 });
    expect(err.nextAction).toBe(
      'Delete one and retry, or upgrade at https://portal.example/dashboard-v3/o/org-1/settings/billing for a higher limit.',
    );
    expect(classifyBillingRefusal(err)?.links.billing).toBe(
      'https://portal.example/dashboard-v3/o/org-1/settings/billing',
    );
    expect(classifyBillingRefusal(err)?.lines).toEqual([
      '  upgrade:   https://portal.example/pricing',
    ]);
  });

  it.each(['environment', 'testlist', 'schedule', 'github_repo', 'fixture', 'project'])(
    'maps raw %s_limit_exceeded to limit_exceeded',
    feature => {
      const err = ApiError.fromEnvelope(
        {
          code: `${feature}_limit_exceeded`,
          message: 'Limit reached.',
          statusCode: 402,
          plan: 'Free',
          limit: 1,
          current: 1,
        },
        402,
      );
      expect(err.code).toBe('FEATURE_GATED');
      expect(err.exitCode).toBe(13);
      expect(err.details).toMatchObject({ reason: 'limit_exceeded', feature });
    },
  );

  it('maps a future limit code by its suffix', () => {
    const err = ApiError.fromEnvelope(
      {
        code: 'newFeature2_limit_exceeded',
        message: 'Limit reached.',
        statusCode: 402,
      },
      402,
    );
    expect(err.code).toBe('FEATURE_GATED');
    expect(err.details).toMatchObject({ reason: 'limit_exceeded', feature: 'newFeature2' });
  });

  it.each([['feature_not_entitled', 'not_entitled']])('maps raw %s to %s', (code, reason) => {
    const err = ApiError.fromEnvelope({ code, message: 'Refused.', statusCode: 403 }, 403);
    expect(err.code).toBe('FEATURE_GATED');
    expect(err.details.reason).toBe(reason);
    expect(err.nextAction).toContain('/dashboard-v3/settings/billing');
    expect(classifyBillingRefusal(err)?.links.pricing).toBe('/pricing');
  });

  it('maps a raw workspace pause body to a paused-workspace refusal', () => {
    const err = ApiError.fromEnvelope(
      {
        statusCode: 403,
        code: 'workspace_paused',
        message: 'This workspace is paused.',
        billingUrl: 'https://portal.example/dashboard-v3/settings/billing',
      },
      403,
    );
    expect(err.code).toBe('FEATURE_GATED');
    expect(err.details).toMatchObject({ reason: 'paused' });
    expect(err.details).not.toHaveProperty('state');
    expect(err.nextAction).toContain('https://portal.example/dashboard-v3/settings/billing');
  });

  it("keeps the raw paused body's own reason and pause fields", () => {
    // The shape `WorkspaceGateException` sends for a paid workspace paused
    // because it is over its target plan's limits, with the deprecated
    // `billing_hold` a current backend still sends — which the wire-code
    // fallback (`paused`) would never produce.
    const err = ApiError.fromEnvelope(
      {
        statusCode: 403,
        code: 'workspace_paused',
        message:
          "This workspace is paused: it is over the Standard plan's limits. Remove the extra items, or upgrade, in Settings → Billing to resume.",
        reason: 'billing_hold',
        holdState: 'paused',
        pauseKind: 'scheduled_downgrade',
        pauseTarget: 'Standard',
        orgId: 'org-1',
      },
      403,
    );
    expect(err.details).toMatchObject({
      reason: 'billing_hold',
      pauseKind: 'scheduled_downgrade',
      pauseTarget: 'Standard',
      orgId: 'org-1',
    });
    expect(classifyBillingRefusal(err)?.reason).toBe('paused');
    expect(err.nextAction).toBe(
      'See /dashboard-v3/o/org-1/settings/billing to resume this workspace, then retry.',
    );
  });

  it('a raw gate body with a reason this CLI does not know keeps it and gets no billing advice', () => {
    const err = ApiError.fromEnvelope(
      { statusCode: 403, code: 'feature_not_entitled', message: 'Refused.', reason: 'new_reason' },
      403,
    );
    expect(err.code).toBe('FEATURE_GATED');
    expect(err.details).toMatchObject({ reason: 'new_reason' });
    expect(classifyBillingRefusal(err)).toBeUndefined();
    expect(err.nextAction).toBe('');
  });

  it('synthesizes a pricing next action for a plan envelope without one', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'FEATURE_GATED',
          message: 'Feature not available.',
          nextAction: '',
          requestId: 'req_plan',
          details: { reason: 'plan', feature: 'schedule', plan: 'Free' },
        },
      },
      403,
      undefined,
      'https://api.testsprite.com',
    );
    expect(err.nextAction).toContain('https://www.testsprite.com/pricing');
  });

  it('keeps a genuine 402 credits envelope in the credits family', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'INSUFFICIENT_CREDITS',
          message: 'Need more credits.',
          nextAction: '',
          requestId: 'req_credits',
          details: { required: 2 },
        },
      },
      402,
    );
    expect(err.code).toBe('INSUFFICIENT_CREDITS');
    expect(err.exitCode).toBe(12);
    expect(err.nextAction).toContain('/pricing');
  });

  it('a 429 body whose code happens to end in `_limit_exceeded` stays RATE_LIMITED, not a non-retriable feature gate', () => {
    const err = ApiError.fromEnvelope(
      { code: 'rate_limit_exceeded', message: 'Too many requests.' },
      429,
    );
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.exitCode).toBe(11);
  });

  it('a raw gate body with no HTTP status only maps a known wire code, not the open-ended suffix', () => {
    const known = ApiError.fromEnvelope({ code: 'workspace_paused', message: 'Paused.' });
    expect(known.code).toBe('FEATURE_GATED');
    const unknownSuffix = ApiError.fromEnvelope({
      code: 'newFeature2_limit_exceeded',
      message: 'Limit reached.',
    });
    expect(unknownSuffix.code).not.toBe('FEATURE_GATED');
  });

  it.each([
    [400, 'VALIDATION_ERROR' as const],
    [401, 'AUTH_INVALID' as const],
    [402, 'INSUFFICIENT_CREDITS' as const],
    [403, 'AUTH_FORBIDDEN' as const],
    [404, 'NOT_FOUND' as const],
    [409, 'CONFLICT' as const],
    [426, 'CLIENT_TOO_OLD' as const],
    [429, 'RATE_LIMITED' as const],
    [501, 'UNSUPPORTED' as const],
    [503, 'UNAVAILABLE' as const],
    [500, 'INTERNAL' as const],
    [418, 'INTERNAL' as const],
  ])('HTTP %d with no envelope → %s', (status, expected) => {
    const err = ApiError.fromEnvelope(null, status);
    expect(err.code).toBe(expected);
  });

  it('uses status fallback when envelope.code is unrecognized', () => {
    const err = ApiError.fromEnvelope(
      { error: { code: 'NEVER_HEARD_OF_IT', message: 'eh', nextAction: '', requestId: 'r' } },
      503,
    );
    expect(err.code).toBe('UNAVAILABLE');
    expect(err.exitCode).toBe(10);
  });

  it('recognizes a well-formed CLIENT_TOO_OLD (426) envelope and echoes the version details', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'CLIENT_TOO_OLD',
          message: 'Your CLI is older than the minimum supported version.',
          nextAction: 'Upgrade with npm i -g @testsprite/testsprite-cli@latest.',
          requestId: 'req_old',
          details: { minVersion: '1.0.0', yourVersion: '0.9.0' },
        },
      },
      426,
    );
    // The code is in the union, so it is trusted directly — NOT remapped.
    expect(err.code).toBe('CLIENT_TOO_OLD');
    expect(err.exitCode).toBe(14);
    expect(err.details).toEqual({ minVersion: '1.0.0', yourVersion: '0.9.0' });
  });

  // Track A dogfood: NestJS raw 404 (route not registered) has the
  // shape `{ message, error: "Not Found", statusCode }`. Previously the
  // parser saw `obj.error = "Not Found"` (a string) and fell through to
  // "Server error.", losing the actually-useful "Cannot POST <path>"
  // message. The current parser distinguishes raw-Express 404s by their
  // `Cannot <METHOD> <path>` pattern and emits an actionable hint.
  it('preserves NestJS raw 404 message + emits route-missing hint', () => {
    const err = ApiError.fromEnvelope(
      {
        message: 'Cannot POST /api/cli/v1/tests/abc/runs',
        error: 'Not Found',
        statusCode: 404,
      },
      404,
    );
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toContain('Cannot POST /api/cli/v1/tests/abc/runs');
    expect(err.message).toContain('endpoint not available');
    expect(err.nextAction).toContain('includes this endpoint');
    expect(err.details.reason).toBe('route-missing');
  });

  it('NestJS-shape 404 with a non-Cannot message falls back to plain message', () => {
    const err = ApiError.fromEnvelope(
      { message: 'something else broke', error: 'Internal Server Error', statusCode: 500 },
      500,
    );
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toBe('something else broke');
    expect(err.nextAction).toBe('');
  });
});

describe('localValidationError', () => {
  it('returns a VALIDATION_ERROR / exit 5 envelope', () => {
    const err = localValidationError('pageSize', 'must be a positive integer');
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.exitCode).toBe(5);
    expect(err.requestId).toBe('local');
  });

  it('kind=flag (default) wraps field name as --flag with camelCase converted to kebab', () => {
    const err = localValidationError('pageSize', 'must be a positive integer');
    expect(err.nextAction).toContain('Flag `--page-size`');
  });

  it('kind=flag passes through already-kebab field names unchanged', () => {
    const err = localValidationError('code-file', 'file does not exist: /tmp/foo.ts');
    expect(err.nextAction).toContain('Flag `--code-file`');
  });

  it('kind=field uses bare field path without double-dash prefix', () => {
    const err = localValidationError(
      'planSteps[0].description',
      'must be a string',
      undefined,
      'field',
    );
    expect(err.nextAction).toContain('Field `planSteps[0].description`');
    expect(err.nextAction).not.toContain('--');
  });

  it('includes accepted values in details when provided', () => {
    const err = localValidationError('type', 'must be one of: frontend, backend', [
      'frontend',
      'backend',
    ]);
    expect(err.details).toMatchObject({
      field: 'type',
      reason: 'must be one of: frontend, backend',
      accepted: ['frontend', 'backend'],
    });
  });

  it('omits accepted key from details when not provided', () => {
    const err = localValidationError('code-file', 'file does not exist: /tmp/x.ts');
    expect(err.details).toEqual({ field: 'code-file', reason: 'file does not exist: /tmp/x.ts' });
    expect('accepted' in err.details).toBe(false);
  });

  // A reason string that already ends in a period (common when a
  // call site composes multiple already-punctuated sentences, e.g.
  // `run --project --target-url` builds its rejection out of an
  // explanatory sentence + an instruction sentence) must not end up with a
  // doubled `..` once the template appends its own trailing period.
  it('does not double the trailing period when reason already ends with one', () => {
    const err = localValidationError(
      'target-url',
      '--target-url has no effect with --all. Remove --target-url.',
    );
    expect(err.nextAction).toBe(
      'Flag `--target-url` is invalid: --target-url has no effect with --all. Remove --target-url.',
    );
    expect(err.nextAction.endsWith('..')).toBe(false);
    expect(err.nextAction.endsWith('.')).toBe(true);
  });

  it('still appends exactly one period when reason has no trailing punctuation', () => {
    const err = localValidationError('pageSize', 'must be a positive integer');
    expect(err.nextAction).toBe('Flag `--page-size` is invalid: must be a positive integer.');
    expect(err.nextAction.endsWith('..')).toBe(false);
  });

  it('kind=argument formats bare positional name wrapped in angle brackets', () => {
    const err = localValidationError(
      'projectId',
      'cannot be empty or whitespace-only',
      undefined,
      'argument',
    );
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.exitCode).toBe(5);
    expect(err.nextAction).toBe(
      'Argument `<project-id>` is invalid: cannot be empty or whitespace-only.',
    );
  });

  it('kind=argument preserves existing bracketed argument names', () => {
    const required = localValidationError(
      '<project-id>',
      'cannot be empty or whitespace-only',
      undefined,
      'argument',
    );
    expect(required.nextAction).toBe(
      'Argument `<project-id>` is invalid: cannot be empty or whitespace-only.',
    );

    const optional = localValidationError(
      '[output-path]',
      'cannot be empty or whitespace-only',
      undefined,
      'argument',
    );
    expect(optional.nextAction).toBe(
      'Argument `[output-path]` is invalid: cannot be empty or whitespace-only.',
    );

    const variadic = localValidationError(
      '<run-id...>',
      'cannot be empty or whitespace-only',
      undefined,
      'argument',
    );
    expect(variadic.nextAction).toBe(
      'Argument `<run-id...>` is invalid: cannot be empty or whitespace-only.',
    );
  });
});

describe('ApiError.getDetail', () => {
  function makeErr(details: Record<string, unknown>): ApiError {
    return ApiError.fromEnvelope({
      error: {
        code: 'PRECONDITION_FAILED',
        message: 'Conflict.',
        nextAction: 'retry',
        requestId: 'req_x',
        details,
      },
    });
  }

  it('returns undefined when details is an empty object and key is absent', () => {
    const err = makeErr({});
    expect(err.getDetail('currentCodeVersion')).toBeUndefined();
  });

  it('returns the value when key exists', () => {
    const err = makeErr({ currentCodeVersion: 'v5' });
    expect(err.getDetail('currentCodeVersion')).toBe('v5');
  });

  it('returns undefined when validator rejects the value', () => {
    const err = makeErr({ currentCodeVersion: 42 });
    const result = err.getDetail<string>(
      'currentCodeVersion',
      (v): v is string => typeof v === 'string',
    );
    expect(result).toBeUndefined();
  });

  it('returns typed value when validator accepts', () => {
    const err = makeErr({ currentCodeVersion: 'v7' });
    const result = err.getDetail<string>(
      'currentCodeVersion',
      (v): v is string => typeof v === 'string',
    );
    expect(result).toBe('v7');
  });

  it('returns undefined for an ApiError whose details parsed as empty object (null-body path)', () => {
    // When the server sends a 412 with no body, details defaults to {}
    const err = ApiError.fromEnvelope(null, 412);
    expect(err.getDetail('currentCodeVersion')).toBeUndefined();
  });
});

describe('TransportError', () => {
  it('maps to UNAVAILABLE / exit 10', () => {
    const err = new TransportError('TLS handshake failed');
    expect(err.code).toBe('UNAVAILABLE');
    expect(err.exitCode).toBe(10);
    expect(err.message).toBe('TLS handshake failed');
  });
});

describe('RequestTimeoutError', () => {
  it('maps to exit 7 (UNSUPPORTED bucket)', () => {
    const err = new RequestTimeoutError(120_000);
    expect(err.exitCode).toBe(7);
    expect(err.name).toBe('RequestTimeoutError');
    expect(err).toBeInstanceOf(CLIError);
  });

  it('message mentions the timeout in seconds and the --request-timeout flag', () => {
    const err = new RequestTimeoutError(120_000);
    expect(err.message).toContain('120s');
    expect(err.message).toContain('--request-timeout');
    expect(err.message).toContain('TESTSPRITE_REQUEST_TIMEOUT_MS');
  });

  it('exposes timeoutMs and requestId', () => {
    const err = new RequestTimeoutError(30_000, 'cli_abc123');
    expect(err.timeoutMs).toBe(30_000);
    expect(err.requestId).toBe('cli_abc123');
  });

  it('defaults requestId to "local" when not supplied', () => {
    const err = new RequestTimeoutError(5_000);
    expect(err.requestId).toBe('local');
  });

  it('rounds timeout to the nearest second in the message', () => {
    // 1500ms → 2s in the message
    const err = new RequestTimeoutError(1_500);
    expect(err.message).toContain('2s');
  });

  it('leaves nextAction unset by default so renderers use the generic advice', () => {
    const err = new RequestTimeoutError(5_000);
    expect(err.nextAction).toBeUndefined();
  });

  it('honors caller-specific message and nextAction overrides', () => {
    const err = new RequestTimeoutError(5_000, 'local', {
      message: 'Environment preflight read timed out after 5s (client-side).',
      nextAction: 'The environment preflight read timed out. Check the backend, then retry.',
    });
    expect(err.message).toBe('Environment preflight read timed out after 5s (client-side).');
    expect(err.message).not.toContain('--request-timeout');
    expect(err.nextAction).toContain('environment preflight read');
    expect(err.code).toBe('REQUEST_TIMEOUT');
    expect(err.exitCode).toBe(7);
    expect(err.timeoutMs).toBe(5_000);
  });
});

describe('INSUFFICIENT_CREDITS detection', () => {
  // (a) Credits envelope → INSUFFICIENT_CREDITS code + exit 12
  it('credits envelope (details.required present) → INSUFFICIENT_CREDITS / exit 12', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message:
            'Insufficient credits: 2 credit(s) required. Top up at https://www.testsprite.com/settings/billing.',
          nextAction: 'Top up at https://www.testsprite.com/settings/billing.',
          requestId: 'req_cred_1',
          details: { required: 2, userId: 'u_1' },
        },
      },
      429,
    );
    expect(err.code).toBe('INSUFFICIENT_CREDITS');
    expect(err.exitCode).toBe(12);
    expect(err.message).toContain('Insufficient credits');
    expect(err.nextAction).toContain('settings/billing');
  });

  it('credits envelope — message-only signal (no details.required)', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Insufficient credits: please top up.',
          nextAction: '',
          requestId: 'req_cred_2',
          details: {},
        },
      },
      429,
    );
    expect(err.code).toBe('INSUFFICIENT_CREDITS');
    expect(err.exitCode).toBe(12);
    // No nextAction from backend AND no apiUrl → synthesized billing hint is
    // route-only (no hardcoded domain — the right portal host is unknown).
    // Pin the real route (/dashboard-v3/settings/billing — bare /settings/billing 404s).
    expect(err.nextAction).toContain('(/dashboard-v3/settings/billing)');
    expect(err.nextAction).toContain('(/pricing)');
    expect(err.nextAction).not.toContain('https://');
  });

  // V3 API keys are membership-bound: a team-org key spends that org's
  // wallet, not the personal one. The CLI has no way to know which kind of
  // key just failed here (this is a client-side synthesis with no backend
  // nextAction), so the synthesized hint must not assert the personal
  // billing page is the ONLY fix — it should also point an org-bound caller
  // at their org admin instead of silently sending them to top up the wrong
  // wallet.
  it('synthesized billing hint does not assert a personal-only path (org-bound key wording)', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Insufficient credits: please top up.',
          nextAction: '',
          requestId: 'req_cred_org',
          details: {},
        },
      },
      429,
    );
    expect(err.nextAction.toLowerCase()).toContain('org admin');
    // The personal-key link is still offered — it's a real, correct fix for
    // the common case, just no longer presented as the only one.
    expect(err.nextAction).toContain('(/dashboard-v3/settings/billing)');
  });

  it('synthesized billing link resolves the PROD portal from a prod apiUrl', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Insufficient credits: please top up.',
          nextAction: '',
          requestId: 'req_cred_prod',
          details: {},
        },
      },
      429,
      undefined,
      'https://api.testsprite.com/api/cli/v1',
    );
    expect(err.nextAction).toContain('https://www.testsprite.com/dashboard-v3/settings/billing');
    expect(err.nextAction).toContain('https://www.testsprite.com/pricing');
  });

  it('synthesized billing link honors the TESTSPRITE_PORTAL_URL override', () => {
    vi.stubEnv('TESTSPRITE_PORTAL_URL', 'https://portal.internal.example.com');
    try {
      const err = ApiError.fromEnvelope(
        {
          error: {
            code: 'RATE_LIMITED',
            message: 'Insufficient credits: please top up.',
            nextAction: '',
            requestId: 'req_cred_dev',
            details: {},
          },
        },
        429,
        undefined,
        'https://api.example.com:8443/api/cli/v1',
      );
      expect(err.nextAction).toContain(
        'https://portal.internal.example.com/dashboard-v3/settings/billing',
      );
      expect(err.nextAction).not.toContain('www.testsprite.com');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('credits envelope — details.required-only signal (message does not mention credits)', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Insufficient credits: 5 credit(s) required.',
          nextAction: '',
          requestId: 'req_cred_3',
          details: { required: 5 },
        },
      },
      429,
    );
    expect(err.code).toBe('INSUFFICIENT_CREDITS');
    expect(err.exitCode).toBe(12);
  });

  it('preserves nextAction from backend when supplied', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Insufficient credits: 2 credit(s) required.',
          nextAction: 'Top up at https://www.testsprite.com/settings/billing.',
          requestId: 'req_cred_4',
          details: { required: 2 },
        },
      },
      429,
    );
    expect(err.nextAction).toBe('Top up at https://www.testsprite.com/settings/billing.');
  });

  // Genuine per-minute throttle must NOT be re-mapped
  it('genuine throttle (Run trigger rate limit exceeded) stays RATE_LIMITED / exit 11', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Run trigger rate limit exceeded: 60 triggers per minute per key.',
          nextAction: 'Wait Retry-After seconds and retry.',
          requestId: 'req_rl_1',
          details: { scope: 'key', retryAfterSec: 30 },
        },
      },
      429,
    );
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.exitCode).toBe(11);
  });

  it('throttle with details.required=0 stays RATE_LIMITED (zero is not a credit cost)', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Run trigger rate limit exceeded.',
          nextAction: '',
          requestId: 'req_rl_2',
          details: { required: 0 },
        },
      },
      429,
    );
    // required=0 is not a valid credit cost; stays RATE_LIMITED
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.exitCode).toBe(11);
  });
});

describe('AMBIGUOUS_ORG detection (409 CONFLICT + reason: ambiguous_org)', () => {
  it('remaps a CONFLICT envelope with details.reason === "ambiguous_org" to AMBIGUOUS_ORG / exit 6', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'CONFLICT',
          message: 'Test id "test_x" resolves in more than one of your organizations.',
          nextAction: 'Open the specific project in the Portal, or contact support.',
          requestId: 'req_ambig_1',
          details: {
            reason: 'ambiguous_org',
            testId: 'test_x',
            candidates: [
              { projectId: 'project_a', orgId: 'org_a' },
              { projectId: 'project_b', orgId: 'org_b' },
            ],
          },
        },
      },
      409,
    );
    expect(err.code).toBe('AMBIGUOUS_ORG');
    expect(err.exitCode).toBe(6);
    // Message/nextAction pass through verbatim — the backend already
    // supplies an actionable template, unlike the INSUFFICIENT_CREDITS
    // sub-case which sometimes synthesizes one for older backends.
    expect(err.message).toContain('resolves in more than one of your organizations');
    expect(err.nextAction).toContain('Open the specific project');
    expect(err.getDetail('testId')).toBe('test_x');
    expect(err.getDetail('candidates')).toEqual([
      { projectId: 'project_a', orgId: 'org_a' },
      { projectId: 'project_b', orgId: 'org_b' },
    ]);
  });

  it('a plain CONFLICT (snapshot in flight, no ambiguous_org reason) stays CONFLICT / exit 6', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'CONFLICT',
          message: 'Snapshot in flight; retry shortly.',
          nextAction: 'Retry in a few seconds.',
          requestId: 'req_conflict_1',
          details: { reason: 'snapshot_in_flight' },
        },
      },
      409,
    );
    expect(err.code).toBe('CONFLICT');
    expect(err.exitCode).toBe(6);
  });

  it('a CONFLICT with an unrelated reason string stays CONFLICT (not falsely remapped)', () => {
    const err = ApiError.fromEnvelope(
      {
        error: {
          code: 'CONFLICT',
          message: 'Another run is already in flight.',
          nextAction: 'Poll it with run wait.',
          requestId: 'req_conflict_2',
          details: { reason: 'run_in_flight', currentRunId: 'run_abc' },
        },
      },
      409,
    );
    expect(err.code).toBe('CONFLICT');
  });
});

describe('writeOutcomeUnknown', () => {
  const answered = (status: number) =>
    ApiError.fromEnvelope(
      { error: { code: 'INTERNAL', message: 'm', nextAction: '', requestId: 'r', details: {} } },
      status,
    );

  it.each([
    ['a dropped connection', new TransportError('reset')],
    ['a request timeout', new RequestTimeoutError(1000)],
    ['an interrupt', new InterruptError('SIGINT')],
    ['an unexpected throw', new Error('boom')],
    ['a 500', answered(500)],
    ['a 2xx the CLI could not read', answered(201)],
  ])('%s may have been applied', (_name, err) => {
    expect(writeOutcomeUnknown(err)).toBe(true);
  });

  it.each([
    ['a local refusal that sent nothing', localValidationError('value', 'bad id')],
    ['a 403', answered(403)],
    ['a 409', answered(409)],
  ])('%s was not applied', (_name, err) => {
    expect(writeOutcomeUnknown(err)).toBe(false);
  });
});
