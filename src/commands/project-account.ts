/**
 * `testsprite project account <verb>`: the accounts a project's tests sign in
 * as. A name is the same account on every environment, and each environment
 * stores its own sign-in for it, so a command that writes a sign-in names the
 * environment with `--env`.
 *
 * Thin facade over `/api/cli/v1/projects/{id}/accounts`; the server owns every
 * rule. A password goes up in the request body, read from a file, and is never
 * echoed.
 */
import { Command } from 'commander';
import type { CommonOptions } from '../lib/client-factory.js';
import { GLOBAL_OPTS_HINT } from '../lib/output.js';
import { readSecretFileGuarded } from '../lib/secret-file.js';
import { renderTextTable, type TextTableColumn } from '../lib/text-table.js';
import { terminalSafeLine, terminalSafeWriter } from '../lib/terminal-text.js';
import { PROJECT_OPTION_HELP } from '../lib/conversation/context.js';
import type { ProjectDeps } from './project.js';
import {
  LIST_SESSION,
  makeClient,
  makeOutput,
  projectOf,
  resolveCommonOptions,
  type CliSignInSession,
} from './project-env.js';
import {
  parseSessionTtl,
  parseSignInMode,
  signInValidationError,
  type SignInMode,
} from './project-sign-in.js';

// ---------------------------------------------------------------------------
// Wire types: `GET|POST /projects/{id}/accounts`,
// `PATCH|DELETE /projects/{id}/accounts/{name}`, `POST /projects/{id}/accounts/{name}/rename`
// ---------------------------------------------------------------------------

/** One account on one environment that has it. An environment with no sign-in has none. */
export interface CliAccountOnEnvironment {
  environment: string;
  /** `account`, `otp` or `manual`. Open string, rendered verbatim. */
  signIn: string;
  description?: string | null;
  username?: string | null;
  /** Every run signs a new account up and runs this account's tests as it. Set in the Portal. */
  newAccountPerRun?: boolean;
  /** A `manual` account's captured login. */
  session?: CliSignInSession;
}

/** One account of the project, with the saved environments that have it. */
export interface CliProjectAccount {
  name: string;
  /** The project's tests that name this account. */
  testCount: number;
  environments: CliAccountOnEnvironment[];
}

export interface CliAccountListResponse {
  accounts: CliProjectAccount[];
}

export interface CliAccountCreateResponse {
  account: CliProjectAccount;
  created: true;
  nextAction: string | null;
}

export interface CliAccountUpdateResponse {
  account: CliProjectAccount;
}

export interface CliAccountRenameResponse {
  account: CliProjectAccount;
  renamedTests: number;
  renamedIn: string[];
}

export interface CliAccountDeleteResponse {
  deleted: true;
  account: string;
  environments: string[];
}

type ProjectOptions = CommonOptions & { projectId: string };

function accountsPath(projectId: string, name?: string): string {
  const base = `/projects/${encodeURIComponent(projectId)}/accounts`;
  return name === undefined ? base : `${base}/${encodeURIComponent(name)}`;
}

/**
 * A name that is empty, or a dot name that would leave the route when used as
 * a path segment, never reaches the server. The server owns every other rule.
 */
function requireName(raw: string | undefined, what: string): string {
  const name = raw?.trim() ?? '';
  if (name.length === 0) {
    throw signInValidationError(`${what} is required and must not be empty.`, 'missing_name');
  }
  if (name === '.' || name === '..') {
    throw signInValidationError(`${what} must not be "." or "..".`, 'invalid_name');
  }
  return name;
}

// ---------------------------------------------------------------------------
// Text rendering
// ---------------------------------------------------------------------------

interface AccountRow {
  account: string;
  on: CliAccountOnEnvironment;
}

function signInCell(on: CliAccountOnEnvironment): string {
  // The stored sign-in is not what a run uses while a new account is signed up for each run.
  if (on.newAccountPerRun) return 'new account per run';
  if (!on.session) return on.signIn;
  const said = Object.hasOwn(LIST_SESSION, on.session.state)
    ? LIST_SESSION[on.session.state]
    : on.session.state;
  return `${on.signIn} (${said})`;
}

function usernameCell(on: CliAccountOnEnvironment): string {
  return on.newAccountPerRun ? '—' : (on.username ?? '—');
}

const ACCOUNT_COLUMNS: ReadonlyArray<TextTableColumn<AccountRow>> = [
  {
    header: 'ACCOUNT',
    width: rows => Math.max(7, ...rows.map(row => row.account.length)),
    render: row => row.account,
  },
  {
    header: 'ENV',
    width: rows => Math.max(3, ...rows.map(row => row.on.environment.length)),
    render: row => row.on.environment,
  },
  {
    header: 'SIGN-IN',
    width: rows => Math.max(7, ...rows.map(row => signInCell(row.on).length)),
    render: row => signInCell(row.on),
  },
  { header: 'USERNAME', width: 0, render: row => usernameCell(row.on) },
];

function rowsOf(accounts: readonly CliProjectAccount[]): AccountRow[] {
  return accounts.flatMap(account =>
    account.environments.map(on => ({ account: account.name, on })),
  );
}

function renderAccountListText(res: CliAccountListResponse): string {
  if (res.accounts.length === 0) {
    return 'No accounts. Add one with: testsprite project account create <account> --env <name> --username <user> --password-file <path>';
  }
  return renderTextTable(rowsOf(res.accounts), ACCOUNT_COLUMNS);
}

function testsNaming(account: CliProjectAccount): string {
  return `${account.testCount} test${account.testCount === 1 ? '' : 's'} name${
    account.testCount === 1 ? 's' : ''
  } ${terminalSafeLine(account.name)}.`;
}

function renderAccountText(account: CliProjectAccount): string {
  return `${renderTextTable(rowsOf([account]), ACCOUNT_COLUMNS)}\n\n${testsNaming(account)}`;
}

// ---------------------------------------------------------------------------
// project account list
// ---------------------------------------------------------------------------

export async function runAccountList(
  opts: ProjectOptions,
  deps: ProjectDeps = {},
): Promise<CliAccountListResponse> {
  const out = makeOutput(opts.output, deps);
  const res = await makeClient(opts, deps).get<CliAccountListResponse>(
    accountsPath(opts.projectId),
  );
  out.print(res, data => renderAccountListText(data as CliAccountListResponse));
  return res;
}

// ---------------------------------------------------------------------------
// project account create
// ---------------------------------------------------------------------------

export interface AccountCreateFlags {
  env?: string;
  signIn?: string;
  username?: string;
  passwordFile?: string;
  otpChannel?: string[];
  sessionTtl?: string;
  description?: string;
}

type AccountSignIn = Exclude<SignInMode, 'public'>;

function requireEnv(raw: string | undefined): string {
  return requireName(raw, '--env');
}

function signInOf(account: string, raw: string): AccountSignIn {
  const mode = parseSignInMode(raw, '--sign-in');
  if (mode === 'public') {
    throw signInValidationError(
      `--sign-in must be account, otp or manual: an account always signs in. To stop one signing in on an environment: testsprite project account delete ${account} --env <name> --confirm.`,
    );
  }
  return mode;
}

function otpChannelsOf(raw: string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const channels = raw.flatMap(value => value.split(',').map(channel => channel.trim()));
  if (channels.length === 0 || channels.some(channel => channel !== 'email' && channel !== 'sms')) {
    throw signInValidationError('--otp-channel accepts email and sms only.');
  }
  return [...new Set(channels)];
}

/** The request `project account create`'s options ask for. Reads `--password-file`; makes no request. */
export function accountCreateBodyOf(
  rawName: string,
  flags: AccountCreateFlags,
): Record<string, unknown> {
  const name = requireName(rawName, '<account>');
  const environment = requireEnv(flags.env);
  const signIn = flags.signIn === undefined ? 'account' : signInOf(name, flags.signIn);
  if (signIn === 'account') {
    if (flags.username === undefined || !flags.username.trim()) {
      throw signInValidationError(
        '--username is required for an account that signs in with a password.',
      );
    }
    if (flags.passwordFile === undefined) {
      throw signInValidationError(
        '--password-file is required for an account that signs in with a password.',
      );
    }
  } else {
    if (flags.username !== undefined) {
      throw signInValidationError(`--username is not valid with --sign-in ${signIn}.`);
    }
    if (flags.passwordFile !== undefined) {
      throw signInValidationError(`--password-file is not valid with --sign-in ${signIn}.`);
    }
  }
  if (flags.sessionTtl !== undefined && signIn !== 'manual') {
    throw signInValidationError('--session-ttl is only valid with --sign-in manual.');
  }
  if (flags.otpChannel !== undefined && signIn !== 'otp') {
    throw signInValidationError('--otp-channel is only valid with --sign-in otp.');
  }
  const otpChannels = otpChannelsOf(flags.otpChannel);
  const sessionReuseTtlSeconds =
    flags.sessionTtl === undefined ? undefined : parseSessionTtl(flags.sessionTtl);
  return {
    name,
    environment,
    ...(flags.signIn !== undefined ? { signIn } : {}),
    ...(signIn === 'account'
      ? {
          username: flags.username,
          password: readSecretFileGuarded('password-file', flags.passwordFile!),
        }
      : {}),
    ...(signIn === 'otp' ? { otpChannels: otpChannels ?? ['email'] } : {}),
    ...(sessionReuseTtlSeconds !== undefined ? { sessionReuseTtlSeconds } : {}),
    ...(flags.description !== undefined ? { description: flags.description } : {}),
  };
}

export async function runAccountCreate(
  opts: ProjectOptions & { body: Record<string, unknown> },
  deps: ProjectDeps = {},
): Promise<CliAccountCreateResponse> {
  const out = makeOutput(opts.output, deps);
  const res = await makeClient(opts, deps).post<CliAccountCreateResponse>(
    accountsPath(opts.projectId),
    { body: opts.body },
  );
  out.print(res, data => renderAccountText((data as CliAccountCreateResponse).account));
  // A saved login is made by a person: the account does not sign in until then.
  if (opts.output === 'text' && res.nextAction) terminalSafeWriter(deps.stderr)(res.nextAction);
  return res;
}

// ---------------------------------------------------------------------------
// project account update
// ---------------------------------------------------------------------------

export interface AccountUpdateFlags {
  env?: string;
  username?: string;
  passwordFile?: string;
  sessionTtl?: string;
  description?: string;
}

/** The change `project account update`'s options ask for. Reads `--password-file`; makes no request. */
export function accountUpdateBodyOf(flags: AccountUpdateFlags): Record<string, unknown> {
  const environment = requireEnv(flags.env);
  if (
    flags.username === undefined &&
    flags.passwordFile === undefined &&
    flags.sessionTtl === undefined &&
    flags.description === undefined
  ) {
    throw signInValidationError(
      'Pass at least one of --username, --password-file, --session-ttl, --description.',
    );
  }
  if (flags.username !== undefined && !flags.username.trim()) {
    throw signInValidationError('--username must not be empty or whitespace-only.');
  }
  if (flags.username !== undefined && flags.passwordFile === undefined) {
    throw signInValidationError(
      '--username needs --password-file: a password belongs to the username it was saved with.',
    );
  }
  const sessionReuseTtlSeconds =
    flags.sessionTtl === undefined ? undefined : parseSessionTtl(flags.sessionTtl);
  return {
    environment,
    ...(flags.username !== undefined ? { username: flags.username } : {}),
    ...(flags.passwordFile !== undefined
      ? { password: readSecretFileGuarded('password-file', flags.passwordFile) }
      : {}),
    ...(sessionReuseTtlSeconds !== undefined ? { sessionReuseTtlSeconds } : {}),
    ...(flags.description !== undefined ? { description: flags.description } : {}),
  };
}

export async function runAccountUpdate(
  opts: ProjectOptions & { name: string; body: Record<string, unknown> },
  deps: ProjectDeps = {},
): Promise<CliAccountUpdateResponse> {
  const out = makeOutput(opts.output, deps);
  const name = requireName(opts.name, '<account>');
  const res = await makeClient(opts, deps).patch<CliAccountUpdateResponse>(
    accountsPath(opts.projectId, name),
    { body: opts.body },
  );
  out.print(res, data => renderAccountText((data as CliAccountUpdateResponse).account));
  return res;
}

// ---------------------------------------------------------------------------
// project account rename
// ---------------------------------------------------------------------------

export async function runAccountRename(
  opts: ProjectOptions & { name: string; to: string },
  deps: ProjectDeps = {},
): Promise<CliAccountRenameResponse> {
  const out = makeOutput(opts.output, deps);
  const name = requireName(opts.name, '<account>');
  const to = requireName(opts.to, '<new-name>');
  const res = await makeClient(opts, deps).post<CliAccountRenameResponse>(
    `${accountsPath(opts.projectId, name)}/rename`,
    { body: { to } },
  );
  out.print(res, data => {
    const renamed = data as CliAccountRenameResponse;
    const tests = `${renamed.renamedTests} test${renamed.renamedTests === 1 ? '' : 's'}`;
    return `${renderTextTable(rowsOf([renamed.account]), ACCOUNT_COLUMNS)}\n\nrenamed: ${terminalSafeLine(name)} → ${terminalSafeLine(renamed.account.name)} (${tests} now name${renamed.renamedTests === 1 ? 's' : ''} it)`;
  });
  return res;
}

// ---------------------------------------------------------------------------
// project account delete
// ---------------------------------------------------------------------------

export async function runAccountDelete(
  opts: ProjectOptions & { name: string; env?: string; confirm: boolean },
  deps: ProjectDeps = {},
): Promise<CliAccountDeleteResponse> {
  const out = makeOutput(opts.output, deps);
  const name = requireName(opts.name, '<account>');
  const environment = opts.env === undefined ? undefined : requireEnv(opts.env);
  if (!opts.confirm) {
    throw signInValidationError(
      `--confirm is required: deleting an account removes its sign-in from ${
        environment === undefined ? 'every environment that has it' : 'the environment'
      }, and a test that names it is then blocked there. ` +
        'See where it is and how many tests name it: testsprite project account list.',
      'missing_required_flag',
    );
  }
  const res = await makeClient(opts, deps).delete<CliAccountDeleteResponse>(
    accountsPath(opts.projectId, name),
    environment === undefined ? {} : { query: { environment } },
  );
  out.print(res, data => {
    const deleted = data as CliAccountDeleteResponse;
    return `deleted: ${terminalSafeLine(deleted.account)} (${deleted.environments
      .map(terminalSafeLine)
      .join(', ')})`;
  });
  return res;
}

// ---------------------------------------------------------------------------
// Commander wiring
// ---------------------------------------------------------------------------

const READ_EXIT_CODE_NOTE =
  '\nExit codes:\n' +
  '  0  success\n' +
  '  3  auth error\n' +
  '  4  project not found\n' +
  '  5  validation error';
const WRITE_EXIT_CODE_NOTE =
  '\nExit codes:\n' +
  '  0  success\n' +
  '  3  auth error\n' +
  '  4  project, environment or account not found\n' +
  '  5  validation error\n' +
  '  6  conflict, or a precondition the write needs';

export function createProjectAccountCommand(deps: ProjectDeps = {}): Command {
  const account = new Command('account')
    .summary('Manage the accounts tests sign in as')
    .description(
      'Manage the accounts the tests of a frontend project sign in as.\n' +
        'A name is the same account on every environment; each environment stores its\n' +
        'own sign-in for it. An environment with no sign-in has no account.',
    );

  account
    .command('list')
    .summary("List a project's accounts on every environment")
    .description(
      "List a project's accounts, one row per account and environment that has it." +
        READ_EXIT_CODE_NOTE,
    )
    .allowExcessArguments(false)
    .option('--project <id>', PROJECT_OPTION_HELP)
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (cmdOpts: { project?: string }, command: Command) => {
      const common = resolveCommonOptions(command, deps.env);
      const projectId = await projectOf(cmdOpts.project, common, deps);
      await runAccountList({ ...common, projectId }, deps);
    });

  account
    .command('create <account>')
    .summary('Add an account to an environment')
    .description(
      'Add an account to an environment, or add one that other environments have to\n' +
        'one more. The name is 1-64 lowercase letters, digits and dashes. Without\n' +
        '--sign-in the account signs in with --username and --password-file.' +
        WRITE_EXIT_CODE_NOTE,
    )
    .allowExcessArguments(false)
    .option('--project <id>', PROJECT_OPTION_HELP)
    .option('--env <name>', 'the environment the account signs in on (required)')
    .option(
      '--sign-in <mode>',
      'account (default), manual or otp (aliases: credentials, sso). manual: log in once in the Portal, runs reuse that session. otp: only for the account that tests naming no account run as. manual and otp: not for local environments',
    )
    .option('--username <user>', 'the username the browser signs in with')
    .option('--password-file <path>', 'read the password from a file')
    .option(
      '--otp-channel <email,sms>',
      'OTP channels: email and/or sms; repeat or comma-separate (default: email)',
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option(
      '--session-ttl <seconds|never>',
      'how long a login made in the Portal is reused: 1–2592000 seconds or never (manual only)',
    )
    .option('--description <text>', 'one line on what the account is for; the agent reads it')
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(
      async (
        name: string,
        cmdOpts: AccountCreateFlags & { project?: string },
        command: Command,
      ) => {
        const common = resolveCommonOptions(command, deps.env);
        // The options are checked before the project is looked up, so a mistyped one makes no request.
        const body = accountCreateBodyOf(name, cmdOpts);
        const projectId = await projectOf(cmdOpts.project, common, deps);
        await runAccountCreate({ ...common, projectId, body }, deps);
      },
    );

  account
    .command('update <account>')
    .summary("Change an account's sign-in on one environment")
    .description(
      "Change an account's username and password, login reuse or description on one\n" +
        'environment. An option that is not given keeps its value, and an account keeps\n' +
        'the way it signs in. For a new name use `project account rename`.' +
        WRITE_EXIT_CODE_NOTE,
    )
    .allowExcessArguments(false)
    .option('--project <id>', PROJECT_OPTION_HELP)
    .option('--env <name>', 'the environment whose sign-in for the account changes (required)')
    .option('--username <user>', 'new username; needs --password-file')
    .option('--password-file <path>', 'read the new password from a file')
    .option(
      '--session-ttl <seconds|never>',
      'how long a login made in the Portal is reused: 1–2592000 seconds or never',
    )
    .option('--description <text>', 'one line on what the account is for; "" removes it')
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(
      async (
        name: string,
        cmdOpts: AccountUpdateFlags & { project?: string },
        command: Command,
      ) => {
        const common = resolveCommonOptions(command, deps.env);
        const body = accountUpdateBodyOf(cmdOpts);
        const projectId = await projectOf(cmdOpts.project, common, deps);
        await runAccountUpdate({ ...common, projectId, name, body }, deps);
      },
    );

  account
    .command('rename <account> <new-name>')
    .summary('Rename an account on every environment')
    .description(
      'Rename an account on every environment that has it, and in every test that\n' +
        'names it. Refused when an environment that has the account already has another\n' +
        'one under the new name.' +
        WRITE_EXIT_CODE_NOTE,
    )
    .allowExcessArguments(false)
    .option('--project <id>', PROJECT_OPTION_HELP)
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (name: string, to: string, cmdOpts: { project?: string }, command: Command) => {
      const common = resolveCommonOptions(command, deps.env);
      const projectId = await projectOf(cmdOpts.project, common, deps);
      await runAccountRename({ ...common, projectId, name, to }, deps);
    });

  account
    .command('delete <account>')
    .summary('Delete an account (requires --confirm)')
    .description(
      'Delete an account from one environment with --env, or from every environment\n' +
        'without. The account that tests naming no account run as is deleted one\n' +
        'environment at a time.\n' +
        'Requires --confirm.' +
        WRITE_EXIT_CODE_NOTE,
    )
    .allowExcessArguments(false)
    .option('--project <id>', PROJECT_OPTION_HELP)
    .option('--env <name>', 'delete it from this environment only')
    .option('--confirm', 'required: explicit confirmation for the destructive operation', false)
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(
      async (
        name: string,
        cmdOpts: { project?: string; env?: string; confirm?: boolean },
        command: Command,
      ) => {
        const common = resolveCommonOptions(command, deps.env);
        const projectId = await projectOf(cmdOpts.project, common, deps);
        await runAccountDelete(
          { ...common, projectId, name, env: cmdOpts.env, confirm: cmdOpts.confirm === true },
          deps,
        );
      },
    );

  return account;
}
