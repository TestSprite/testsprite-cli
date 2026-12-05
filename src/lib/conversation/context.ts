import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureStateGitignore } from '../git-utils.js';
import { CLIError, InterruptError } from '../errors.js';
import type { OutputMode } from '../output.js';
import { terminalSafeLine } from '../terminal-text.js';

/**
 * What the CLI remembers in a working folder (`.testsprite/agent.json`): the
 * project last worked on here and the conversation last started from here on
 * each project, so the commands that follow need neither. It is this
 * machine's state, so the folder ignores itself in git, as tool caches do.
 */
interface FolderState {
  projectId?: string;
  conversations?: Record<string, string>;
  /** Conversation id → the card this folder last showed for it: what `apply` and `reject` decide. */
  cards?: Record<string, string>;
}

const STATE_DIR = '.testsprite';
const STATE_FILE = 'agent.json';

export interface ContextDeps {
  env?: NodeJS.ProcessEnv;
  /**
   * The folder the state lives in: the repository root, else the working
   * directory. Given as a function, it is asked only when the state is needed,
   * so a command told its project never asks git for the root.
   */
  root: string | (() => string);
}

/** The help text of `--project <id>` on every command that takes its project this way. */
export const PROJECT_OPTION_HELP =
  'project id (default: TESTSPRITE_PROJECT_ID, else the one last used in this folder)';

function rootOf(deps: ContextDeps): string {
  return typeof deps.root === 'function' ? deps.root() : deps.root;
}

function readState(root: string): FolderState {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the CLI's own state under the folder it runs in, never a path from input.
    const parsed: unknown = JSON.parse(readFileSync(join(root, STATE_DIR, STATE_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as FolderState) : {};
  } catch {
    return {};
  }
}

function writeState(root: string, state: FolderState): void {
  const dir = join(root, STATE_DIR);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the CLI's own state under the folder it runs in, never a path from input.
  mkdirSync(dir, { recursive: true });
  ensureStateGitignore(dir);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the CLI's own state under the folder it runs in, never a path from input.
  writeFileSync(join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/** The project a command works on, and whether it came from this folder's state rather than the caller. */
export interface ResolvedProject {
  projectId: string;
  /** Neither `--project` nor `TESTSPRITE_PROJECT_ID` named it: it is the one last worked on here. */
  remembered: boolean;
}

/** `--project`, else `TESTSPRITE_PROJECT_ID`, else the project last worked on in this folder. */
export function resolveProject(flag: string | undefined, deps: ContextDeps): ResolvedProject {
  const given = flag?.trim() || (deps.env ?? process.env).TESTSPRITE_PROJECT_ID?.trim();
  if (given) return { projectId: given, remembered: false };
  const projectId = readState(rootOf(deps)).projectId;
  if (!projectId) {
    throw new CLIError(
      'No project. Pass --project <id> (see `testsprite project list`) or set TESTSPRITE_PROJECT_ID; ' +
        'this folder remembers it after that.',
      5,
      'VALIDATION_ERROR',
    );
  }
  return { projectId, remembered: true };
}

/** `--project`, else `TESTSPRITE_PROJECT_ID`, else the project last worked on in this folder. */
export function resolveProjectId(flag: string | undefined, deps: ContextDeps): string {
  return resolveProject(flag, deps).projectId;
}

/**
 * Say (text mode) which project a command took from the folder: the one last
 * worked on here is easy to mistake for the one just meant. By name when the
 * caller's lookup gives it; a lookup that fails leaves the id alone.
 */
export async function announceRememberedProject(
  projectId: string,
  stderr: (line: string) => void,
  name?: () => Promise<string>,
): Promise<void> {
  let projectName: string | undefined;
  if (name) {
    try {
      projectName = await name();
    } catch (err) {
      if (err instanceof InterruptError) throw err;
    }
  }
  const id = terminalSafeLine(projectId);
  stderr(
    `Project: ${projectName ? `${terminalSafeLine(projectName)} (${id})` : id}, the one last used in this folder; ` +
      'pass --project for another.',
  );
}

export interface SelectProjectDeps extends ContextDeps {
  /** Text mode names the folder's project on stderr; a JSON caller reads the id from the result. */
  output: OutputMode;
  stderr: (line: string) => void;
  /** The project's name for that line. */
  name?: (projectId: string) => Promise<string>;
}

/**
 * The project a command works on: `--project`, else `TESTSPRITE_PROJECT_ID`,
 * else the one last worked on in this folder, said so on stderr when it is the
 * folder's. Every command that takes `--project <id>` chooses this way, except
 * `ci run`, which runs where no folder has worked on anything, and
 * `run --project`, which selects a whole-project run rather than a project.
 */
export async function selectProject(
  flag: string | undefined,
  deps: SelectProjectDeps,
): Promise<string> {
  const { projectId, remembered } = resolveProject(flag, deps);
  if (remembered && deps.output !== 'json') {
    const { name } = deps;
    await announceRememberedProject(projectId, deps.stderr, name && (() => name(projectId)));
  }
  return projectId;
}

/** Make a project the one this folder works on, as `project create` does for the project it makes. */
export function rememberProject(root: string, projectId: string): void {
  const state = readState(root);
  if (state.projectId === projectId) return;
  writeState(root, { ...state, projectId });
}

/** Remember the project and its conversation for the next command run in this folder. */
export function rememberConversation(
  root: string,
  projectId: string,
  conversationId: string,
): void {
  const state = readState(root);
  writeState(root, {
    ...state,
    projectId,
    conversations: { ...state.conversations, [projectId]: conversationId },
  });
}

/**
 * `--conversation`, else the one last started from this folder on the
 * project. Never a guess: a conversation someone else is having, in the
 * portal or another folder, is only ever reached by its id.
 */
export function resolveConversationId(
  flag: string | undefined,
  projectId: string,
  deps: ContextDeps,
): string {
  const id = flag?.trim() || readState(rootOf(deps)).conversations?.[projectId];
  if (!id) {
    throw new CLIError(
      'No conversation was started from this folder on this project. Start one with ' +
        '`testsprite plan "<what to test>"`, or name one with --conversation <id> ' +
        '(`testsprite status --list` shows yours).',
      5,
      'VALIDATION_ERROR',
    );
  }
  return id;
}

/** Remember the card a conversation showed here, so `apply` and `reject` decide that one. */
export function rememberCard(root: string, conversationId: string, cardId: string): void {
  const state = readState(root);
  if (state.cards?.[conversationId] === cardId) return;
  writeState(root, { ...state, cards: { ...state.cards, [conversationId]: cardId } });
}

/** The card this folder last showed for a conversation, if any. */
export function shownCard(root: string, conversationId: string): string | undefined {
  return readState(root).cards?.[conversationId];
}
