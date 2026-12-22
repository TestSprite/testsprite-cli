import { describe, expect, it } from 'vitest';
import { terminalSafe } from '../terminal-text.js';
import { environmentNotes, type PlanEnvironment } from './environment.js';

const env = (over: Partial<PlanEnvironment>): PlanEnvironment => ({
  name: 'staging',
  url: 'https://staging.example.com',
  isDefault: false,
  accounts: [],
  ...over,
});

describe('environmentNotes', () => {
  it('says nothing for an app with no account, or with one that signs in with a password', () => {
    expect(environmentNotes(env({}))).toEqual([]);
    expect(environmentNotes(env({ accounts: [{ name: 'main', signIn: 'account' }] }))).toEqual([]);
  });

  it('says nothing for a backend project, whose environments list no accounts', () => {
    expect(environmentNotes(env({ accounts: undefined }))).toEqual([]);
  });

  it('says nothing for an app on this machine: the agent asks for the tunnel itself', () => {
    expect(environmentNotes(env({ name: 'local-3000', url: 'http://localhost:3000' }))).toEqual([]);
  });

  it('keeps its own words after a name that opens an escape', () => {
    const [note] = environmentNotes(
      env({ name: 'stg\u001b]', accounts: [{ name: 'coach', signIn: 'manual' }] }),
    ).map(note => terminalSafe(note));
    expect(note).toContain('The "stg" environment has a saved login (coach)');
  });

  it('names every saved login and says each needs a person in the live browser', () => {
    const [note] = environmentNotes(
      env({
        accounts: [
          { name: 'main', signIn: 'account' },
          { name: 'coach', signIn: 'manual' },
          { name: 'owner', signIn: 'manual' },
        ],
      }),
    );
    expect(note).toContain('has a saved login (coach, owner)');
    expect(note).toContain("a person can sign in once in the conversation's live browser");
  });
});
