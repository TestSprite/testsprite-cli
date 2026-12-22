import { terminalSafeLine } from '../terminal-text.js';

/** An environment as `GET /projects/{id}/env` lists it, as far as a plan needs it. */
export interface PlanEnvironment {
  id?: string;
  name: string;
  url: string;
  isDefault: boolean;
  /** The accounts a frontend environment has; absent on a backend project. */
  accounts?: { name: string; signIn: string }[];
}

/**
 * What the caller should know before the agent starts on this environment:
 * what only a person can do there. Said up front so nobody learns it from a
 * run that went half way. An environment on this machine needs no note: the
 * agent asks for the tunnel itself when it finds none.
 */
export function environmentNotes(environment: PlanEnvironment): string[] {
  // Each note is one line naming the server's name: it stays on the line, so
  // it can neither start one nor take the words after it.
  const name = terminalSafeLine(environment.name);
  const notes: string[] = [];
  const savedLogins = (environment.accounts ?? [])
    .filter(account => account.signIn === 'manual')
    .map(account => terminalSafeLine(account.name));
  if (savedLogins.length > 0) {
    notes.push(
      `The "${name}" environment has a saved login (${savedLogins.join(', ')}). The agent can't reuse it yet: it covers what it reaches without that login, and a person can sign in once in the conversation's live browser.`,
    );
  }
  return notes;
}
