import { ApiError } from '../lib/errors.js';

export type SignInMode = 'public' | 'account' | 'otp' | 'manual';

export function signInValidationError(message: string, reason = 'invalid_sign_in_flags'): ApiError {
  return ApiError.fromEnvelope({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Invalid request.',
      nextAction: message,
      requestId: 'local',
      details: { reason },
    },
  });
}

export function parseSignInMode(raw: string | undefined, flag: string): SignInMode {
  const aliases: Record<string, SignInMode> = {
    public: 'public',
    account: 'account',
    otp: 'otp',
    manual: 'manual',
    none: 'public',
    credentials: 'account',
    sso: 'manual',
  };
  const key = raw?.toLowerCase();
  const mode = key !== undefined && Object.hasOwn(aliases, key) ? aliases[key] : undefined;
  if (!mode)
    throw signInValidationError(
      `${flag} must be one of: public, account, otp, manual, none, credentials, sso.`,
    );
  return mode;
}

export function parseSessionTtl(raw: string): number {
  if (raw === 'never') return -1;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 2_592_000)
    throw signInValidationError(
      '--session-ttl must be an integer from 1 to 2592000 seconds, or never.',
    );
  return Number(raw);
}
