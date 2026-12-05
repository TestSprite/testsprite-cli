/**
 * Shared `HttpClient` factory used by every command: one place resolves the
 * profile, endpoint and key, so no command can drift from another.
 *
 * The factory is intentionally narrow: it only takes the HTTP-relevant
 * deps. Per-command deps (auth's `prompt`, test's `createTunnelClient`) stay
 * with the command.
 */
import type { Command } from 'commander';
import { loadConfig, resolveProfileName, type Config } from './config.js';
import { DEFAULT_PROFILE, defaultCredentialsPath } from './credentials.js';
import { ApiError, localValidationError } from './errors.js';
import { facadeBaseUrl } from './facade.js';
import type { DebugEvent, FetchImpl, HttpClientOptions } from './http.js';
import {
  HttpClient,
  REQUEST_TIMEOUT_DEFAULT_MS,
  REQUEST_TIMEOUT_MAX_MS,
  REQUEST_TIMEOUT_MIN_MS,
} from './http.js';
import { globalShutdown, type ShutdownHandle } from './interrupt.js';
import { resolveOutputMode, type OutputMode } from './output.js';
import { redactDeep } from './redact.js';
import { noteServerVersion } from './version-notice.js';
import { VERSION } from '../version.js';
import { jsonForTerminal, terminalSafeWriter, verboseWriter } from './terminal-text.js';

export interface CommonOptions {
  profile: string;
  output: OutputMode;
  endpointUrl?: string;
  debug: boolean;
  /**
   * When true: emit human-readable transition messages (HTTP retry, rate-limit,
   * polling-mode switch) to stderr without the full debug JSON firehose.
   * Sits between the default (silent retries) and `--debug` (full trace).
   */
  verbose?: boolean;
  /**
   * Per-request wall-clock timeout in milliseconds. Applied to every
   * outgoing fetch call. Defaults to {@link REQUEST_TIMEOUT_DEFAULT_MS}
   * (120 000 ms). Set via `--request-timeout <s>` flag (seconds) or
   * `TESTSPRITE_REQUEST_TIMEOUT_MS` env var (milliseconds).
   *
   * Precedence: `--request-timeout` flag > `TESTSPRITE_REQUEST_TIMEOUT_MS`
   * env var > default (120s).
   *
   * Clamped to [{@link REQUEST_TIMEOUT_MIN_MS}, {@link REQUEST_TIMEOUT_MAX_MS}].
   */
  requestTimeoutMs?: number;
}

export interface ClientFactoryDeps {
  env?: NodeJS.ProcessEnv;
  credentialsPath?: string;
  fetchImpl?: FetchImpl;
  stderr?: (line: string) => void;
  /**
   * Shutdown signal composed into every outgoing fetch.
   * Defaults to `globalShutdown.signal` so an armed SIGINT/SIGTERM aborts an
   * in-flight request; tests inject their own controller's signal.
   */
  shutdownSignal?: AbortSignal;
  /**
   * Pre-resolved config. When supplied, the factory skips its own `loadConfig`
   * call entirely. Callers that already resolved config (e.g. doctor, which
   * must survive an unreadable credentials file) pass it through so the client
   * never re-reads — and re-fails on — the file.
   */
  config?: Config;
  /** Defaults to `globalShutdown` so disarmed signals can see in-flight requests. */
  shutdown?: Pick<ShutdownHandle, 'runCriticalOperation'>;
}

/**
 * Accepted TestSprite API-key prefixes, in the order they are reported to the
 * user. Three families exist today and all three authenticate:
 *
 *   - `sk-user-…`   legacy encrypted-envelope key — acts as the human
 *   - `sk-member-…` membership key — acts as ONE org membership of that human
 *   - `tsp_…`       the pre-rename spelling of a membership key (`sk-member-…`);
 *                   still issued to nobody, still valid for everyone holding one
 *
 * `sk-member-` is deliberately NOT shortened to `sk-` here: this list is only
 * a fail-fast format check, but keeping the full prefixes means the message
 * below can name exactly what the server will accept.
 */
export const API_KEY_PREFIXES = ['sk-user-', 'sk-member-', 'tsp_'] as const;

/**
 * Resolve per-request timeout in milliseconds.
 *
 * Precedence: `--request-timeout` flag (already converted to ms by the caller)
 * > `TESTSPRITE_REQUEST_TIMEOUT_MS` env var > default (120s).
 *
 * The flag is supplied in seconds (consistent with `--timeout`); the caller
 * multiplies by 1000 before storing in `opts.requestTimeoutMs`. The env var
 * is in milliseconds to give scripts sub-second granularity and match the
 * typical convention for `*_MS` env vars.
 *
 * Values are clamped to [REQUEST_TIMEOUT_MIN_MS, REQUEST_TIMEOUT_MAX_MS];
 * values below the minimum are raised to 1s, values above the maximum are
 * lowered to 10m — both silently (no exit 5), since this is a tuning knob,
 * not a safety-critical gate.
 */
export function resolveRequestTimeoutMs(
  opts: Pick<CommonOptions, 'requestTimeoutMs'>,
  env: NodeJS.ProcessEnv,
): number {
  // Flag (already in ms) takes precedence.
  if (opts.requestTimeoutMs !== undefined) {
    return clampRequestTimeout(opts.requestTimeoutMs);
  }
  // Env var (milliseconds).
  const envRaw = env.TESTSPRITE_REQUEST_TIMEOUT_MS;
  if (envRaw !== undefined) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampRequestTimeout(parsed);
    }
  }
  return REQUEST_TIMEOUT_DEFAULT_MS;
}

function clampRequestTimeout(ms: number): number {
  return Math.min(Math.max(Math.round(ms), REQUEST_TIMEOUT_MIN_MS), REQUEST_TIMEOUT_MAX_MS);
}

/**
 * Validate that the resolved API endpoint is a syntactically valid http(s)
 * URL before it is used to build requests.
 *
 * Unlike the `--target-url` guard in `target-url.ts`, this deliberately does
 * NOT reject localhost or private addresses: the API endpoint legitimately
 * points at a non-production, local-dev or mock backend of TestSprite's own,
 * on a private host. It
 * only catches a malformed value (unparseable, or a non-http(s) scheme) so the
 * operator gets a fast, actionable VALIDATION_ERROR (exit 5) instead of an
 * opaque `Invalid URL` (exit 1, a raw `new URL()` throw) or a misleading
 * `fetch failed / Service temporarily unavailable` emitted only after a full
 * retry-and-backoff cycle.
 *
 * The value can originate from `--endpoint-url`, `TESTSPRITE_API_URL`, or the
 * credentials file `api_url`. The message names none of them: they are for
 * TestSprite's own use and no user-facing text mentions them.
 */
export function assertValidEndpointUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw localValidationError(
      'endpoint-url',
      `"${rawUrl}" is not a valid URL — provide an http(s) URL (e.g. https://api.testsprite.com)`,
      undefined,
      'field',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw localValidationError(
      'endpoint-url',
      `scheme "${parsed.protocol.replace(/:$/, '')}" is not supported — use http or https ` +
        `(e.g. https://api.testsprite.com)`,
      undefined,
      'field',
    );
  }
}

/**
 * Reject a key that isn't a TestSprite key, up front — so a malformed key
 * fails fast instead of a slow live `fetch failed`. Checks only the prefix +
 * non-empty body against {@link API_KEY_PREFIXES}, so it can never reject a
 * real key of any issued family.
 */
export function assertValidApiKeyFormat(apiKey: string): void {
  const matchesPrefix = (prefix: string): boolean =>
    apiKey.startsWith(prefix) && apiKey.length > prefix.length;
  if (!API_KEY_PREFIXES.some(matchesPrefix)) {
    const shown = API_KEY_PREFIXES.map(p => `\`${p}\``).join(', ');
    throw localValidationError(
      'api-key',
      `must be a TestSprite API key beginning with one of ${shown} (create one in the dashboard, then run \`testsprite setup\`)`,
      undefined,
      'field',
    );
  }
}

/** Up-front key validation: TestSprite format + legal HTTP header value. */
export function assertValidApiKey(apiKey: string): void {
  assertValidApiKeyFormat(apiKey);
  assertValidApiKeyHeaderValue(apiKey);
}

export function assertValidApiKeyHeaderValue(apiKey: string): void {
  const reason =
    'must be a non-empty HTTP header value; paste the raw key without smart punctuation, emoji, or line breaks';

  if (apiKey.trim().length === 0) {
    throw localValidationError('api-key', reason, undefined, 'field');
  }

  for (let i = 0; i < apiKey.length; i += 1) {
    const code = apiKey.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code > 0xff) {
      throw localValidationError('api-key', reason, undefined, 'field');
    }
  }
}

/**
 * Parse the `--request-timeout <seconds>` flag value into milliseconds.
 *
 * Returns `undefined` when the flag was omitted (the factory then falls back to
 * the `TESTSPRITE_REQUEST_TIMEOUT_MS` env var, else the 120s default).
 *
 * A supplied-but-invalid value (non-numeric, zero, or negative) throws a typed
 * VALIDATION_ERROR (exit 5) rather than being silently dropped. An explicit
 * `--request-timeout 30s` typo previously resolved to `undefined` and the
 * command ran with the default 120s deadline — the operator believed they had
 * set a timeout but had not, with no signal. Failing loudly here is consistent
 * with every other validated flag (`--page-size`, `--output`, `--type`).
 *
 * Out-of-range but positive values are intentionally NOT rejected — they flow
 * through to {@link resolveRequestTimeoutMs}, which clamps to
 * `[REQUEST_TIMEOUT_MIN_MS, REQUEST_TIMEOUT_MAX_MS]`. The env-var path stays
 * lenient by design (a stray global env var should not hard-fail every
 * command); only the explicit per-invocation flag is strict.
 *
 * This single definition replaces five byte-identical copies that previously
 * lived in `auth`, `project`, `usage`, `init`, and `test` — drift between them
 * would have silently changed timeout behaviour depending on the command.
 */
export function parseRequestTimeoutFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    // Surface the offending value in the message (same as assertValidEndpointUrl)
    // so the operator sees exactly what they typed.
    throw localValidationError(
      'request-timeout',
      `"${raw}" is not valid — must be a positive number of seconds`,
    );
  }
  return Math.round(n * 1000); // seconds → milliseconds
}

/**
 * The global flags as a command reads them (`--profile`, `--output`,
 * `--endpoint-url`, `--debug`, `--verbose`, `--request-timeout`).
 * An invalid `--output` or `--request-timeout` is a validation error (exit 5),
 * never a silent fall-back.
 */
export function resolveCommonOptions(command: Command, env?: NodeJS.ProcessEnv): CommonOptions {
  const globals = command.optsWithGlobals() as Partial<CommonOptions> & {
    requestTimeout?: string;
  };
  return {
    profile: resolveProfileName(globals.profile, env),
    output: resolveOutputMode(globals.output),
    endpointUrl: globals.endpointUrl,
    debug: globals.debug ?? false,
    verbose: globals.verbose ?? false,
    requestTimeoutMs: parseRequestTimeoutFlag(globals.requestTimeout),
  };
}

/**
 * The profile name to echo in a missing-key error, or `undefined` to keep the
 * generic wording.
 *
 * Two cases are deliberately not named. The default profile is the plain
 * "not set up yet" case, where naming it adds nothing. And a name shaped like
 * a TestSprite API key is withheld: the credentials-file guard only checks
 * that a name is a safe INI section (`/^[A-Za-z0-9._-]+$/`), which every key
 * format also satisfies, so `TESTSPRITE_PROFILE=$SOME_KEY_VAR` would otherwise
 * print the key to stderr and into `details` under `--output json` — straight
 * into a CI log.
 */
function nameableProfile(profile: string): string | undefined {
  if (profile === DEFAULT_PROFILE) return undefined;
  if (API_KEY_PREFIXES.some(prefix => profile.startsWith(prefix))) return undefined;
  return profile;
}

export function makeHttpClient(opts: CommonOptions, deps: ClientFactoryDeps = {}): HttpClient {
  return new HttpClient(resolveHttpClientOptions(opts, deps));
}

export type HttpClientFactory = (
  overrides?: Pick<HttpClientOptions, 'requestTimeoutMs' | 'shutdownSignal'>,
) => HttpClient;

/** Resolve the profile once so related requests share an identity and endpoint. */
export function createHttpClientFactory(
  opts: CommonOptions,
  deps: ClientFactoryDeps = {},
): HttpClientFactory {
  const snapshot = Object.freeze(resolveHttpClientOptions(opts, deps));
  return overrides => new HttpClient({ ...snapshot, ...overrides });
}

function resolveHttpClientOptions(opts: CommonOptions, deps: ClientFactoryDeps): HttpClientOptions {
  const stderr = terminalSafeWriter(deps.stderr);
  const env = deps.env ?? process.env;
  const requestTimeoutMs = resolveRequestTimeoutMs(opts, env);

  const credentialsPath = deps.credentialsPath ?? defaultCredentialsPath();
  const config =
    deps.config ??
    loadConfig({
      profile: opts.profile,
      endpointUrl: opts.endpointUrl,
      env,
      credentialsPath,
    });
  // Catch a malformed endpoint (from --endpoint-url / TESTSPRITE_API_URL /
  // credentials) before the auth check so a config typo surfaces as a clear
  // VALIDATION_ERROR rather than an opaque URL throw or a retried "fetch failed".
  assertValidEndpointUrl(config.apiUrl);
  if (!config.apiKey) throw ApiError.authRequired(undefined, nameableProfile(config.profile));
  assertValidApiKey(config.apiKey);
  return {
    baseUrl: facadeBaseUrl(config.apiUrl),
    apiKey: config.apiKey,
    fetchImpl: deps.fetchImpl,
    onDebug: opts.debug ? (event: DebugEvent) => stderr(formatDebug(event)) : undefined,
    onTransition: opts.verbose ? verboseWriter(stderr) : undefined,
    // Warn once if the backend advertises a minimum supported version above
    // this binary's. Gating (opt-out env, TTY, output mode) lives in
    // noteServerVersion; the client just forwards the observed headers.
    onServerVersion: info =>
      noteServerVersion(info, {
        currentVersion: VERSION,
        env,
        isTTY: process.stderr.isTTY === true,
        outputMode: opts.output,
        stderr,
      }),
    env,
    requestTimeoutMs,
    shutdownSignal: deps.shutdownSignal ?? globalShutdown.signal,
    shutdown: deps.shutdown ?? globalShutdown,
  };
}

/**
 * `DebugEvent` today carries only method/url/attempt/status/errorCode/
 * durationMs/requestId/delayMs — no headers or body — so there is nothing to
 * redact in the current shape. This still routes through `redactDeep` so a
 * future field (request/response headers or body added to `DebugEvent` for
 * richer `--debug` tracing) is protected from day one rather than needing a
 * second fix when that lands. Exported for direct unit coverage of that
 * forward-compatibility contract.
 */
export function formatDebug(event: DebugEvent): string {
  return `[debug ${new Date().toISOString()}] ${jsonForTerminal(redactDeep(event))}`;
}
