/**
 * The commands, options and arguments removed since 0.17.0, and where each one
 * went. Calling one is still an unknown command or option, or one argument too
 * many (exit 5); the error adds this line, and the JSON envelope carries it as
 * `nextAction`, so a script or an installed agent skill that still calls one is
 * told what to run instead. The CHANGELOG's "Removed" tables are the source for
 * every row.
 */

import { DRY_RUN_COMMANDS } from './preview.js';

const READ_RESULTS =
  'read results with: testsprite result list --test <test-id> | --run <run-id>, and testsprite result get <result-id>';
const WRITE_TESTS =
  'tests are written by the project\'s agent: testsprite plan "<what to test>", then testsprite apply';
const PLAN_TESTS =
  'tests are written and changed by the project\'s agent: testsprite plan "<what to test>" (or testsprite reply in an open conversation), then testsprite apply';
const CHANGE_TESTS =
  'change or remove a test through the project\'s agent: testsprite plan "<test> should ..." (or testsprite reply in an open conversation), then testsprite apply';
const NO_CI_REPLACEMENT =
  'there is no replacement; read deployment history with gh api repos/<owner>/<repo>/deployments and link the platform with its CLI';

/**
 * Each removed command, under the group it was looked up in (`''` is the
 * root), and what replaced it. Only the first unknown name is looked up, so a
 * removed group's line holds for every command it had.
 */
const REMOVED_COMMANDS: Readonly<Record<string, ReadonlyMap<string, string>>> = {
  test: new Map([
    ['result', READ_RESULTS],
    ['steps', READ_RESULTS],
    ['failure', READ_RESULTS],
    ['artifact', READ_RESULTS],
    ['diff', 'there is no replacement; compare two `result get` outputs'],
    [
      'code',
      'a run\'s script is in its result: testsprite result get <result-id> --out <dir> writes script.py; change a test through the project\'s agent: testsprite plan "<test> should ...", then testsprite apply',
    ],
    ['create', WRITE_TESTS],
    ['create-batch', WRITE_TESTS],
    ['scaffold', WRITE_TESTS],
    ['lint', WRITE_TESTS],
    ['plan', PLAN_TESTS],
    ['update', CHANGE_TESTS],
    ['delete', CHANGE_TESTS],
    ['delete-batch', CHANGE_TESTS],
    [
      'rerun',
      'use testsprite run <test-id...>, or testsprite run --project <project-id> for `--all`; `run` takes no `--status` or `--skip-terminal`',
    ],
    ['flaky', 'there is no replacement; run testsprite run <test-id> again'],
    ['open', 'open the portalUrl: link that testsprite run prints'],
  ]),
  project: new Map([
    ['docs', 'attach the document to the request: testsprite plan --file <path>'],
    [
      'sign-in',
      'who a test signs in as is an account: testsprite project account create <account> --env <name>, with --username and --password-file, or --sign-in manual|otp',
    ],
    [
      'credential',
      'use testsprite project env create --project <project-id> or testsprite project env update <name> --project <project-id> with --auth and --credential-file',
    ],
    [
      'auto-auth',
      'use testsprite project env update <name> --project <project-id> --auto-auth-file <json>; --auth switches it off',
    ],
  ]),
  ci: new Map([
    ['doctor', NO_CI_REPLACEMENT],
    ['connect', NO_CI_REPLACEMENT],
  ]),
  auth: new Map([
    ['configure', 'use testsprite setup'],
    ['whoami', 'use testsprite auth status'],
    ['logout', 'use testsprite auth remove --confirm'],
  ]),
  '': new Map([['init', 'use testsprite setup']]),
};

/**
 * Where an unknown command went, scoped to the group it was looked up in
 * (`''` for the root).
 */
export function removedCommandPointer(groupPath: string, name: string): string | undefined {
  if (groupPath === 'test' && name === 'run')
    return '`test run` was removed; use testsprite run <test-id...> or testsprite run --project <project-id>';
  if (groupPath === 'test' && (name === 'wait' || name === 'cancel'))
    return `\`test ${name}\` was removed; use testsprite run ${name} <run-id...>`;
  if (groupPath === 'testlist' && name === 'run')
    return '`testlist run` was removed; use testsprite run --testlist <list-id>; select a subset with testsprite run <test-id...> --testlist <list-id>';
  if (groupPath === 'schedule' && name === 'run') {
    return '`schedule run list` was removed in 0.17.0; view schedule runs in the Portal';
  }
  const replacement = Object.hasOwn(REMOVED_COMMANDS, groupPath)
    ? REMOVED_COMMANDS[groupPath]!.get(name)
    : undefined;
  if (replacement === undefined) return undefined;
  const path = groupPath === '' ? name : `${groupPath} ${name}`;
  return `\`${path}\` was removed in 0.17.0; ${replacement}`;
}

const ENV_CREATE =
  'set it on an environment once the project exists: testsprite project env create --name default --url <url> (the folder remembers the project `project create` made)';
const ENV_UPDATE =
  'set it on an environment: testsprite project env update <name> --project <project-id> with the same flag';
const ACCOUNT_CREATE =
  'a test account is an account on an environment: testsprite project account create <account> --env <name> --username <user> --password-file <path>';
const ACCOUNT_UPDATE =
  "change an account's username or password on an environment: testsprite project account update <account> --env <name> --username <user> --password-file <path>";
const ACCOUNT_SIGN_IN =
  'the way of signing in belongs to an account: testsprite project account create <account> --env <name> --sign-in manual|otp (--session-ttl with manual, --otp-channel with otp)';
const NO_RESULT_ON_A_CASE =
  'a test case carries no result; read its results with testsprite result list --test <test-id> (--limit 1 for the latest)';

const ADDRESS_OPTIONS = ['--url', '--local'];
const ACCOUNT_OPTIONS = ['--username', '--password', '--password-file'];

const LOCAL_ENVIRONMENT =
  'the address lives on the environment: testsprite project env create --project <project-id> --name local --url http://localhost:<port>, then testsprite run <test-id...> --env local (no flag when it is the default) opens the tunnel';

/** The options removed in 0.18.0, by the command that took them, and what replaced them. */
const REMOVED_IN_0_18: ReadonlyArray<[string, string]> = [
  ['run --local', LOCAL_ENVIRONMENT],
  [
    'run --local-host',
    'the host lives on the environment: testsprite project env create --project <project-id> --name local --url http://127.0.0.1:<port> (or http://[::1]:<port>)',
  ],
  [
    'run --target-url',
    "a run's address is its environment's: testsprite project env create --project <project-id> --name <name> --url <url>, then testsprite run <test-id...> --env <name>; for a pull request preview, testsprite ci run --env <name> --target-url <url>",
  ],
];

/** The commands that took `--idempotency-key` until 0.19.0. */
const IDEMPOTENCY_KEY_COMMANDS: ReadonlySet<string> = new Set([
  'project create',
  'project update',
  'project delete',
  'project env create',
  'project env update',
  'project env delete',
  'project env set-default',
  'schedule create',
  'schedule update',
  'schedule delete',
  'testlist create',
  'testlist update',
  'testlist delete',
  'testlist add',
  'testlist remove',
  'run',
  'ci run',
]);

const LOOPBACK_URL =
  "the address is --url: testsprite project env create --name local --url http://localhost:<port> (127.0.0.1 or [::1] for another loopback host; the app's entry path may follow)";

const NO_PORT_CHECK_SKIP =
  'there is no replacement: the check that the app is listening always runs, so start the app first and drop the option';

const NO_SAVE_REFUSAL =
  'there is no replacement: an environment is saved whether or not its port answers, with a warning when it does not, so drop the option';

/** The options removed in 0.19.0, by the command that took them, and what replaced them. */
const REMOVED_IN_0_19: ReadonlyArray<[string, string]> = [
  ['project env create --local', LOOPBACK_URL],
  ['project env create --local-host', LOOPBACK_URL],
  ['project env update --local', LOOPBACK_URL.replace('create --name local', 'update <name>')],
  ['project env update --local-host', LOOPBACK_URL.replace('create --name local', 'update <name>')],
  ['run --skip-preflight', NO_PORT_CHECK_SKIP],
  [
    'ci run --skip-preflight',
    'there is no replacement: the check that --target-url answers always runs, so wait until the preview is up (--wait-for-status <name>) and drop the option',
  ],
  ['project env create --skip-preflight', NO_SAVE_REFUSAL],
  ['project env update --skip-preflight', NO_SAVE_REFUSAL],
  [
    'run --no-cancel-on-interrupt',
    'there is no replacement: when a tunnel this command opened closes, the CLI asks the server to cancel the runs still using it and reports the outcome, so drop the option',
  ],
];

const NO_TEST_ID_ATTRIBUTES =
  "there is no replacement: the CLI no longer sets a project's test-id attributes, so drop the option";

/** The options removed in 0.20.0, by the command that took them, and what replaced them. */
const REMOVED_IN_0_20: ReadonlyArray<[string, string]> = [
  ['project create --test-id-attributes', NO_TEST_ID_ATTRIBUTES],
  ['project update --test-id-attributes', NO_TEST_ID_ATTRIBUTES],
  ['project update --clear-test-id-attributes', NO_TEST_ID_ATTRIBUTES],
];

const SET_INSTRUCTION =
  'instructions are a project setting: testsprite project settings set --project <project-id> --instruction <text> (or --instruction-file <path>)';

const ENVIRONMENT_LIMIT =
  'the limit of tests in flight at once belongs to the environment: testsprite project env update <name> --max-concurrency <n> (a tunnel runs at most 5)';

/** The options removed in 1.0.0, by the command that took them, and what replaced them. */
const REMOVED_IN_1_0: ReadonlyArray<[string, string]> = [
  ['project create --instruction', `${SET_INSTRUCTION}, once the project exists`],
  ['project update --instruction', SET_INSTRUCTION],
  ['run --max-concurrency', ENVIRONMENT_LIMIT],
  ['ci run --max-concurrency', ENVIRONMENT_LIMIT],
  ...ACCOUNT_OPTIONS.flatMap((option): [string, string][] => [
    [`project env create ${option}`, `${ACCOUNT_CREATE}, once the environment exists`],
    [`project env update ${option}`, ACCOUNT_UPDATE],
  ]),
  ...['--sign-in', '--otp-channel', '--session-ttl'].map((option): [string, string] => [
    `project env create ${option}`,
    `${ACCOUNT_SIGN_IN}, once the environment exists`,
  ]),
  [
    'project env update --clear-credentials',
    'remove the account from the environment: testsprite project account delete <account> --env <name> --confirm',
  ],
];

/** The options removed in 0.17.0, by the command that took them, and what replaced them. */
const REMOVED_IN_0_17: ReadonlyArray<[string, string]> = [
  ...ADDRESS_OPTIONS.map((option): [string, string] => [`project create ${option}`, ENV_CREATE]),
  ...ADDRESS_OPTIONS.map((option): [string, string] => [`project update ${option}`, ENV_UPDATE]),
  ...ACCOUNT_OPTIONS.flatMap((option): [string, string][] => [
    [`project create ${option}`, `${ACCOUNT_CREATE}, once the project has an environment`],
    [`project update ${option}`, ACCOUNT_UPDATE],
  ]),
  [
    'project create --description',
    'there is no replacement: a project has no description, so omit it',
  ],
  ...['project create', 'project update'].map((command): [string, string] => [
    `${command} --skip-preflight`,
    'there is no replacement: a project takes no address, and saving an environment never depends on its port answering, so drop the option',
  ]),
  ['test list --status', NO_RESULT_ON_A_CASE],
  ['test list --env', NO_RESULT_ON_A_CASE],
  ['test list --created-from', NO_RESULT_ON_A_CASE],
];

/**
 * Every removed option, as `<command> <option>`, with the release that removed
 * it and what replaced it.
 */
const REMOVED_OPTIONS: ReadonlyMap<string, { version: string; replacement: string }> = new Map(
  (
    [
      ['0.17.0', REMOVED_IN_0_17],
      ['0.18.0', REMOVED_IN_0_18],
      ['0.19.0', REMOVED_IN_0_19],
      ['0.20.0', REMOVED_IN_0_20],
      ['1.0.0', REMOVED_IN_1_0],
    ] as const
  ).flatMap(([version, options]) =>
    options.map(([option, replacement]): [string, { version: string; replacement: string }] => [
      option,
      { version, replacement },
    ]),
  ),
);

/**
 * The options `test run`, `test rerun` and `testlist run` took that root `run`
 * never did.
 */
const NOT_ON_RUN = new Map<string, string>([
  [
    '--status',
    'name the tests: testsprite run <test-id...> with the caseKey of each result that testsprite result list --run <run-id> --status failed,blocked lists',
  ],
  [
    '--skip-terminal',
    'there is no replacement: name the tests to run, testsprite run <test-id...>',
  ],
  ['--all', 'run a whole project with testsprite run --project <project-id>'],
  ['--case', 'name the tests: testsprite run <test-id...> --testlist <list-id>'],
]);

/** The `project env` commands that took the project as their first argument until 0.18.0, and the argument each keeps. */
const PROJECT_ENV_ARGUMENTS: ReadonlyMap<string, string> = new Map([
  ['list', ''],
  ['get', ' <name>'],
  ['create', ''],
  ['update', ' <name>'],
  ['delete', ' <name>'],
  ['set-default', ' <name>'],
]);

/**
 * Where a `project env` command's project argument went, for the command given
 * one argument too many. Commander's own error stands; this line names the
 * three ways a project is chosen now, so an older script or installed skill is
 * told what to run.
 */
export function removedArgumentPointer(commandPath: string): string | undefined {
  const [group, sub, verb, ...rest] = commandPath.split(' ');
  if (group !== 'project' || sub !== 'env' || verb === undefined || rest.length > 0)
    return undefined;
  const argument = PROJECT_ENV_ARGUMENTS.get(verb);
  if (argument === undefined) return undefined;
  return (
    `\`${commandPath} <project-id>${argument}\` was removed in 0.19.0; the project is --project <id>, ` +
    `TESTSPRITE_PROJECT_ID, or the one last used in this folder: testsprite ${commandPath}${argument} --project <project-id>`
  );
}

/**
 * `--dry-run` was a global option until 0.19.0. It is now an option of the
 * commands whose effect cannot be read from their arguments, so at the root
 * it is misplaced and on any other command it is gone.
 */
function dryRunPointer(commandPath: string): string {
  const previews = DRY_RUN_COMMANDS.map(command => `testsprite ${command}`).join(', ');
  if (commandPath === '')
    return `\`--dry-run\` is no longer a global option; put it after the command it previews (${previews})`;
  return `\`${commandPath} --dry-run\` was removed in 0.19.0; \`--dry-run\` now previews only ${previews}`;
}

/**
 * Where an unknown option went, from Commander's own message for it and the
 * command it was given to. Only the option's name is read: it ends at `=`, so a
 * value given with it (a password, from an older script) is never in the line.
 */
export function removedOptionPointer(commandPath: string, message: string): string | undefined {
  const option = /unknown option '(--[^='\s]+)/.exec(message)?.[1];
  if (option === undefined) return undefined;
  if (option === '--dry-run') return dryRunPointer(commandPath);
  if (option === '--idempotency-key' && IDEMPOTENCY_KEY_COMMANDS.has(commandPath))
    return `\`${commandPath} --idempotency-key\` was removed in 0.19.0; drop the option`;
  const notOnRun = commandPath === 'run' ? NOT_ON_RUN.get(option) : undefined;
  if (notOnRun !== undefined) return `\`run\` takes no \`${option}\`; ${notOnRun}`;
  const removed = REMOVED_OPTIONS.get(`${commandPath} ${option}`);
  return removed === undefined
    ? undefined
    : `\`${commandPath} ${option}\` was removed in ${removed.version}; ${removed.replacement}`;
}
