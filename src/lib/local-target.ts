/**
 * Loopback target handling (`project env create --url http://localhost:<port>`) and the pre-charge port probe.
 *
 * Separate from `target-url-preflight.ts` on purpose, even though both answer
 * "is the thing I am about to bill a run against actually there". They probe
 * two different mechanisms and must not share one:
 *
 *   - `--target-url` is fetched by a browser inside a Lambda, so probing it
 *     with `fetch()` (proxy dispatcher and all) is the closest local analogue,
 *     and an ambiguous result downgrades to a warning because the CLI is not
 *     the machine that will do the fetching.
 *   - a local environment's address is dialled by the vendored tunnel client running *in
 *     this very process*, with `net.connect`, against the candidate set
 *     {@link resolveDialCandidates} produces. So the probe uses that same
 *     function and the same kind of socket. A pass means at least one TCP
 *     connection actually completed; every other result refuses. In
 *     particular, `ETIMEDOUT` can be a dropped SYN with no listener at all,
 *     so it is not evidence that something is bound. That is why this one is
 *     allowed to be the gate that runs BEFORE the mint and therefore before
 *     any run row or credit spend exists.
 */

import * as net from 'node:net';
import { ApiError, localValidationError } from './errors.js';
import { resolveDialCandidates } from '../vendor/tunnel-client/index.js';

/**
 * The loopback spellings a tunnel target may use.
 *
 * This is a MIRROR of the server's `isLoopbackString`
 * (backend-v2.0 `libs/net/private-address.ts`), which accepts exactly
 * `localhost`, `127.0.0.1` and `::1` — not "anything in 127.0.0.0/8". Keeping
 * the two identical is the whole point of validating client-side at all: a
 * value this accepts and the server rejects would fail with
 * `tunnel-target-not-local` AFTER a tunnel had already been minted, and a
 * value this rejects but the server accepts is a capability silently withheld.
 */
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'] as const;

export type LoopbackHost = (typeof LOOPBACK_HOSTS)[number];

/**
 * Per-candidate dial budget. Deliberately short: this is a loopback connect on
 * the caller's own machine, where a live listener answers in microseconds. A
 * long budget would only lengthen the wait before an honest refusal.
 */
export const LOCAL_PORT_PROBE_TIMEOUT_MS = 2_000;

export type LocalPortProbeOutcome = { verdict: 'ok' } | { verdict: 'refuse'; reason: string };

export interface LocalPortProbeDeps {
  /**
   * Dial one candidate; resolve on connect, reject on failure. Defaults to a
   * real `net.connect`. Injectable so a test can count the attempts.
   */
  connect?: (host: string, port: number, timeoutMs: number) => Promise<void>;
  /** Candidate resolver. Defaults to the vendored client's own. */
  resolveCandidates?: (
    host: string,
    port: number,
  ) => Promise<Array<{ host: string; port: number }>>;
}

/**
 * The loopback spelling a host string names, or `undefined` when it names
 * anything else. Accepts bracketed IPv6 (`[::1]`, as `URL.hostname` renders
 * it) and any letter case.
 */
export function loopbackHost(raw: string): LoopbackHost | undefined {
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const candidate = unbracketed.trim().toLowerCase();
  return LOOPBACK_HOSTS.find(host => host === candidate);
}

/** The app on this machine a loopback `--url` names on an environment write: its host and port. */
export interface StoredLocalTarget {
  host: LoopbackHost;
  port: number;
}

/** Parse a loopback URL the stored-target API and tunnel can reach: host, port and, if any, the app's entry path. */
export function parseLoopbackTargetUrl(
  raw: string,
  field = 'target-url',
): StoredLocalTarget | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  const host = loopbackHost(parsed.hostname);
  if (host === undefined) return undefined;
  // Read the explicit port from the input: URL.port drops the default :80.
  const match = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):([0-9]+)(?:\/[^?#]*)?$/.exec(raw);
  const port = match === null ? 0 : Number(match[2]);
  if (match === null || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw localValidationError(
      field,
      'loopback URLs must use http://localhost:<port>, http://127.0.0.1:<port>, or http://[::1]:<port>, with a port between 1 and 65535; ' +
        "a path may follow (the app's entry page), a query, fragment or credentials may not",
    );
  }
  return { host, port };
}

/**
 * The local target a stored-target write names: the host and port of a
 * loopback `--url`, validated strictly because the URL is what runs are
 * billed against. `undefined` for a public URL, or no URL.
 */
export function parseStoredLocalTarget(opts: { url?: string }): StoredLocalTarget | undefined {
  return opts.url === undefined ? undefined : parseLoopbackTargetUrl(opts.url, 'url');
}

/**
 * The warning for a stored-target write (`project env create` / `project env
 * update` with a loopback `--url`) whose port has nothing listening, or
 * `undefined` when something answers. The environment is saved either way: the
 * app does not have to be up to describe where it will be. A run on it is what
 * refuses a dead port.
 */
export async function storedLocalTargetWarning(
  target: StoredLocalTarget,
  deps: LocalPortProbeDeps = {},
): Promise<string | undefined> {
  const outcome = await probeLocalPort(target.host, target.port, deps);
  if (outcome.verdict !== 'refuse') return undefined;
  const targetUrl = buildLocalTargetUrl(target.host, target.port);
  return `Warning: nothing is listening on ${targetUrl}; start your app there before running tests on this environment.`;
}

/** `http://<host>:<port>`, with IPv6 bracketed as the URL grammar requires. */
export function buildLocalTargetUrl(host: LoopbackHost, port: number): string {
  const authority = host.includes(':') ? `[${host}]` : host;
  return `http://${authority}:${port}`;
}

function dialOnce(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
    };
    const timer = setTimeout(() => {
      cleanup();
      const err = new Error(`connect timeout ${timeoutMs}ms`) as NodeJS.ErrnoException;
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
    socket.once('connect', () => {
      cleanup();
      resolve();
    });
    socket.once('error', err => {
      cleanup();
      reject(err);
    });
  });
}

function formatDialTarget(host: string, port: number): string {
  const authority = host.includes(':') ? `[${host}]` : host;
  return `${authority}:${port}`;
}

function describeDialFailure(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === undefined || code === message) return message;
  return `${code} (${message})`;
}

/**
 * Dial every candidate {@link resolveDialCandidates} produces for
 * `host:port`. ANY successful connect is a pass — `localhost` resolves to both
 * `127.0.0.1` and `::1`, and a dev server bound to one family must never be
 * reported dead because the other refused.
 */
export async function probeLocalPort(
  host: string,
  port: number,
  deps: LocalPortProbeDeps = {},
): Promise<LocalPortProbeOutcome> {
  const resolveCandidates = deps.resolveCandidates ?? resolveDialCandidates;
  const connect = deps.connect ?? dialOnce;

  const candidates = await resolveCandidates(host, port);
  if (candidates.length === 0) {
    return {
      verdict: 'refuse',
      reason: `tried resolving ${formatDialTarget(host, port)}; resolver returned no dial candidates`,
    };
  }

  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      await connect(candidate.host, candidate.port, LOCAL_PORT_PROBE_TIMEOUT_MS);
      return { verdict: 'ok' };
    } catch (err) {
      failures.push(
        `${formatDialTarget(candidate.host, candidate.port)} -> ${describeDialFailure(err)}`,
      );
    }
  }

  return {
    verdict: 'refuse',
    reason:
      `no candidate connected to ${formatDialTarget(host, port)}; attempts: ` + failures.join('; '),
  };
}

/**
 * Run {@link probeLocalPort} and either throw (refuse) or no-op (ok).
 *
 * Call this BEFORE minting a tunnel. That ordering is the feature: telemetry
 * measured 1,003 blocked-with-URL CLI runs, 55.5% of the third-party-tunnel
 * ones blocked, every one of them charged, because the run row and its credit
 * spend happen before the Lambda ever discovers the target is dead. A dev
 * server that is not running is the single most likely local-environment mistake, and
 * this is the only place it can be caught for free.
 */
export async function assertLocalPortListening(
  host: LoopbackHost | string,
  port: number,
  opts: { environmentName?: string },
  _stderrFn: (line: string) => void,
  deps: LocalPortProbeDeps = {},
): Promise<void> {
  const outcome = await probeLocalPort(host, port, deps);
  if (outcome.verdict === 'refuse') {
    throw ApiError.fromEnvelope({
      error: {
        code: 'VALIDATION_ERROR',
        message:
          opts.environmentName !== undefined
            ? `Nothing is listening on ${host}:${port} (environment "${opts.environmentName}").`
            : `Nothing is listening on ${host}:${port}, so a tunnel run would fail after being billed.`,
        nextAction:
          opts.environmentName !== undefined
            ? `Start your app on ${host}:${port}, then run the command again.`
            : `Start your app on port ${port} first, or point the environment at the port it is actually ` +
              'serving.',
        requestId: 'local',
        details: {
          field: 'local',
          reason: 'local-port-not-listening',
          host,
          port,
          probeReason: outcome.reason,
        },
      },
    });
  }
}
