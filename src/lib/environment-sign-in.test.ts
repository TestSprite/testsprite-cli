import { describe, expect, it } from 'vitest';
import { environmentsWithSignIn, withSignIn } from './environment-sign-in.js';

const base = {
  id: 'env-1',
  name: 'staging',
  url: 'https://staging.example',
  isDefault: true,
  updatedAt: '2026-09-01T00:00:00.000Z',
  variables: {},
};

describe('withSignIn', () => {
  it('passes a server that already sends signIn through untouched', () => {
    const env = { ...base, signIn: { mode: 'account', username: 'qa' } };
    expect(withSignIn(env)).toBe(env);
  });

  it('builds signIn from the five legacy fields and drops them', () => {
    expect(
      withSignIn({
        ...base,
        authMode: 'account',
        hasCredentials: true,
        username: 'qa',
        enableOtp: false,
      }),
    ).toEqual({ ...base, signIn: { mode: 'account', username: 'qa' } });
    // An old server never named the OTP inbox, and a manual environment keeps no account.
    expect(
      withSignIn({
        ...base,
        authMode: 'otp',
        hasCredentials: false,
        username: null,
        enableOtp: true,
      }).signIn,
    ).toEqual({ mode: 'otp', username: null });
    expect(
      withSignIn({
        ...base,
        authMode: 'manual',
        hasCredentials: false,
        username: 'x',
        enableOtp: false,
      }).signIn,
    ).toEqual({ mode: 'manual', username: null });
  });

  it('renames the manualLogin block to the session', () => {
    const env = withSignIn({
      ...base,
      authMode: 'manual',
      hasCredentials: false,
      username: null,
      enableOtp: false,
      manualLogin: {
        session: 'expired',
        capturedAt: '2026-11-14T23:43:05.000Z',
        expiresAt: '2026-11-14T23:45:05.000Z',
        sessionReuseTtlSeconds: 120,
      },
    });
    expect(env.signIn).toEqual({
      mode: 'manual',
      username: null,
      session: {
        state: 'expired',
        capturedAt: '2026-11-14T23:43:05.000Z',
        expiresAt: '2026-11-14T23:45:05.000Z',
        ttlSeconds: 120,
      },
    });
    expect(env).not.toHaveProperty('manualLogin');
  });

  it('leaves a shape that is neither alone', () => {
    const odd = { ...base };
    expect(withSignIn(odd)).toBe(odd);
  });
});

describe('environmentsWithSignIn', () => {
  it('reshapes environment and environments[] and keeps the rest of the body', () => {
    const body = environmentsWithSignIn({
      environment: {
        ...base,
        authMode: 'public',
        hasCredentials: false,
        username: null,
        enableOtp: false,
      },
      environments: [{ ...base, signIn: { mode: 'account', username: 'qa' } }],
      created: true,
    });
    expect(body.created).toBe(true);
    expect((body.environment as { signIn?: unknown }).signIn).toEqual({
      mode: 'public',
      username: null,
    });
    expect((body.environments[0] as { signIn?: unknown }).signIn).toEqual({
      mode: 'account',
      username: 'qa',
    });
  });
});
