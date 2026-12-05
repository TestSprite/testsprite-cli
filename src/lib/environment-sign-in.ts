import type { CliSignIn } from '../commands/project-env.js';

/**
 * The fields a server before the `signIn` object sent for an environment's
 * sign-in. Read once, at the response boundary, so every renderer and check
 * sees one shape whichever server answered.
 */
interface LegacySignInFields {
  authMode?: unknown;
  hasCredentials?: unknown;
  username?: unknown;
  enableOtp?: unknown;
  manualLogin?: unknown;
}

const LEGACY_MANUAL_TTL_SECONDS = 3600;

function legacySession(login: unknown): CliSignIn['session'] | undefined {
  if (typeof login !== 'object' || login === null) return undefined;
  const { session, capturedAt, expiresAt, sessionReuseTtlSeconds } = login as Record<
    string,
    unknown
  >;
  if (typeof session !== 'string') return undefined;
  return {
    state: session,
    capturedAt: typeof capturedAt === 'string' ? capturedAt : null,
    expiresAt: typeof expiresAt === 'string' ? expiresAt : null,
    ttlSeconds:
      typeof sessionReuseTtlSeconds === 'number'
        ? sessionReuseTtlSeconds
        : LEGACY_MANUAL_TTL_SECONDS,
  };
}

/** `T` with the legacy fields gone and `signIn` present. */
export type WithSignIn<T> = Omit<T, keyof LegacySignInFields> & { signIn: CliSignIn };

/**
 * An environment with its `signIn` object, built from the five legacy fields
 * when the server sent those instead. A server that already sends `signIn`
 * passes through untouched; so does anything that is not an environment.
 */
export function withSignIn<T extends object>(env: T): WithSignIn<T> {
  const { authMode, hasCredentials, username, enableOtp, manualLogin, signIn, ...rest } = env as T &
    LegacySignInFields & { signIn?: unknown };
  if (typeof signIn === 'object' && signIn !== null) return env as WithSignIn<T>;
  if (typeof authMode !== 'string') return env as WithSignIn<T>;
  void hasCredentials;
  void enableOtp;
  const session = legacySession(manualLogin);
  return {
    ...rest,
    signIn: {
      mode: authMode,
      username: authMode === 'account' && typeof username === 'string' ? username : null,
      ...(session ? { session } : {}),
    },
  } as WithSignIn<T>;
}

/** A response body whose `environment` / `environments` carry `signIn`, whichever server answered. */
export function environmentsWithSignIn<T extends object>(body: T): T {
  const source = body as T & { environment?: unknown; environments?: unknown };
  const environment =
    typeof source.environment === 'object' && source.environment !== null
      ? withSignIn(source.environment)
      : undefined;
  const listed: unknown[] | undefined = Array.isArray(source.environments)
    ? source.environments
    : undefined;
  const environments = listed?.map(env =>
    typeof env === 'object' && env !== null ? withSignIn(env) : env,
  );
  const changed =
    (environment !== undefined && environment !== source.environment) ||
    (environments !== undefined && environments.some((env, i) => env !== listed?.[i]));
  if (!changed) return body;
  return {
    ...source,
    ...(environment !== undefined ? { environment } : {}),
    ...(environments !== undefined ? { environments } : {}),
  } as T;
}
