import { describe, expect, it } from 'vitest';
import {
  removedArgumentPointer,
  removedCommandPointer,
  removedOptionPointer,
} from './removed-commands.js';

const WRITE =
  'tests are written by the project\'s agent: testsprite plan "<what to test>", then testsprite apply';
const PLAN =
  'tests are written and changed by the project\'s agent: testsprite plan "<what to test>" (or testsprite reply in an open conversation), then testsprite apply';
const CHANGE =
  'change or remove a test through the project\'s agent: testsprite plan "<test> should ..." (or testsprite reply in an open conversation), then testsprite apply';
const READ_RESULTS =
  'read results with: testsprite result list --test <test-id> | --run <run-id>, and testsprite result get <result-id>';
const NO_CI =
  'there is no replacement; read deployment history with gh api repos/<owner>/<repo>/deployments and link the platform with its CLI';

describe('removedCommandPointer', () => {
  it.each([
    // The launch commands that moved to `run`.
    [
      'test',
      'run',
      '`test run` was removed; use testsprite run <test-id...> or testsprite run --project <project-id>',
    ],
    ['test', 'wait', '`test wait` was removed; use testsprite run wait <run-id...>'],
    ['test', 'cancel', '`test cancel` was removed; use testsprite run cancel <run-id...>'],
    [
      'testlist',
      'run',
      '`testlist run` was removed; use testsprite run --testlist <list-id>; select a subset with testsprite run <test-id...> --testlist <list-id>',
    ],
    [
      'schedule',
      'run',
      '`schedule run list` was removed in 0.17.0; view schedule runs in the Portal',
    ],
    // The read commands `result list` / `result get` replaced.
    ['test', 'result', `\`test result\` was removed in 0.17.0; ${READ_RESULTS}`],
    ['test', 'steps', `\`test steps\` was removed in 0.17.0; ${READ_RESULTS}`],
    ['test', 'failure', `\`test failure\` was removed in 0.17.0; ${READ_RESULTS}`],
    ['test', 'artifact', `\`test artifact\` was removed in 0.17.0; ${READ_RESULTS}`],
    [
      'test',
      'diff',
      '`test diff` was removed in 0.17.0; there is no replacement; compare two `result get` outputs',
    ],
    // `test code get` and `test code put` share the one name that is looked up.
    [
      'test',
      'code',
      '`test code` was removed in 0.17.0; a run\'s script is in its result: testsprite result get <result-id> --out <dir> writes script.py; change a test through the project\'s agent: testsprite plan "<test> should ...", then testsprite apply',
    ],
    // The commands that wrote tests.
    ['test', 'create', `\`test create\` was removed in 0.17.0; ${WRITE}`],
    ['test', 'create-batch', `\`test create-batch\` was removed in 0.17.0; ${WRITE}`],
    ['test', 'scaffold', `\`test scaffold\` was removed in 0.17.0; ${WRITE}`],
    ['test', 'lint', `\`test lint\` was removed in 0.17.0; ${WRITE}`],
    // `test plan generate`, `accept` and `put` share the one name that is looked up.
    ['test', 'plan', `\`test plan\` was removed in 0.17.0; ${PLAN}`],
    ['test', 'update', `\`test update\` was removed in 0.17.0; ${CHANGE}`],
    ['test', 'delete', `\`test delete\` was removed in 0.17.0; ${CHANGE}`],
    ['test', 'delete-batch', `\`test delete-batch\` was removed in 0.17.0; ${CHANGE}`],
    [
      'test',
      'rerun',
      '`test rerun` was removed in 0.17.0; use testsprite run <test-id...>, or testsprite run --project <project-id> for `--all`; `run` takes no `--status` or `--skip-terminal`',
    ],
    [
      'test',
      'flaky',
      '`test flaky` was removed in 0.17.0; there is no replacement; run testsprite run <test-id> again',
    ],
    [
      'test',
      'open',
      '`test open` was removed in 0.17.0; open the portalUrl: link that testsprite run prints',
    ],
    [
      'project',
      'docs',
      '`project docs` was removed in 0.17.0; attach the document to the request: testsprite plan --file <path>',
    ],
    [
      'project',
      'sign-in',
      '`project sign-in` was removed in 0.17.0; who a test signs in as is an account: testsprite project account create <account> --env <name>, with --username and --password-file, or --sign-in manual|otp',
    ],
    [
      'project',
      'credential',
      '`project credential` was removed in 0.17.0; use testsprite project env create --project <project-id> or testsprite project env update <name> --project <project-id> with --auth and --credential-file',
    ],
    [
      'project',
      'auto-auth',
      '`project auto-auth` was removed in 0.17.0; use testsprite project env update <name> --project <project-id> --auto-auth-file <json>; --auth switches it off',
    ],
    ['ci', 'doctor', `\`ci doctor\` was removed in 0.17.0; ${NO_CI}`],
    ['ci', 'connect', `\`ci connect\` was removed in 0.17.0; ${NO_CI}`],
    // The hidden aliases; a root command is looked up in the group ''.
    ['', 'init', '`init` was removed in 0.17.0; use testsprite setup'],
    ['auth', 'configure', '`auth configure` was removed in 0.17.0; use testsprite setup'],
    ['auth', 'whoami', '`auth whoami` was removed in 0.17.0; use testsprite auth status'],
    ['auth', 'logout', '`auth logout` was removed in 0.17.0; use testsprite auth remove --confirm'],
  ])('%j %j', (group, name, pointer) => {
    expect(removedCommandPointer(group, name)).toBe(pointer);
    expect(pointer).not.toContain('\n');
  });

  it.each([
    ['test', 'bogus'],
    ['project', 'create'],
    ['project', 'result'],
    ['project env', 'result'],
    ['', 'create'],
    ['', 'run'],
    ['ci', 'init'],
    ['schedule', 'open'],
  ])('%j %j is not a removed command', (group, name) => {
    expect(removedCommandPointer(group, name)).toBeUndefined();
  });
});

describe('removedOptionPointer', () => {
  const ENV_CREATE =
    'set it on an environment once the project exists: testsprite project env create --name default --url <url> (the folder remembers the project `project create` made)';
  const ACCOUNT_CREATE =
    'a test account is an account on an environment: testsprite project account create <account> --env <name> --username <user> --password-file <path>';
  const ACCOUNT_UPDATE =
    "change an account's username or password on an environment: testsprite project account update <account> --env <name> --username <user> --password-file <path>";
  const ACCOUNT_SIGN_IN =
    'the way of signing in belongs to an account: testsprite project account create <account> --env <name> --sign-in manual|otp (--session-ttl with manual, --otp-channel with otp)';
  const ENV_UPDATE =
    'set it on an environment: testsprite project env update <name> --project <project-id> with the same flag';
  const NO_RESULT =
    'a test case carries no result; read its results with testsprite result list --test <test-id> (--limit 1 for the latest)';

  it.each([
    [
      'run',
      '--all',
      '`run` takes no `--all`; run a whole project with testsprite run --project <project-id>',
    ],
    [
      'run',
      '--case',
      '`run` takes no `--case`; name the tests: testsprite run <test-id...> --testlist <list-id>',
    ],
    [
      'run',
      '--status',
      '`run` takes no `--status`; name the tests: testsprite run <test-id...> with the caseKey of each result that testsprite result list --run <run-id> --status failed,blocked lists',
    ],
    [
      'run',
      '--skip-terminal',
      '`run` takes no `--skip-terminal`; there is no replacement: name the tests to run, testsprite run <test-id...>',
    ],
    [
      'project create',
      '--description',
      '`project create --description` was removed in 0.17.0; there is no replacement: a project has no description, so omit it',
    ],
    ...['--url', '--local'].map(option => [
      'project create',
      option,
      `\`project create ${option}\` was removed in 0.17.0; ${ENV_CREATE}`,
    ]),
    ...['--url', '--local'].map(option => [
      'project update',
      option,
      `\`project update ${option}\` was removed in 0.17.0; ${ENV_UPDATE}`,
    ]),
    ...['--username', '--password', '--password-file'].flatMap(option => [
      [
        'project create',
        option,
        `\`project create ${option}\` was removed in 0.17.0; ${ACCOUNT_CREATE}, once the project has an environment`,
      ],
      [
        'project update',
        option,
        `\`project update ${option}\` was removed in 0.17.0; ${ACCOUNT_UPDATE}`,
      ],
      [
        'project env create',
        option,
        `\`project env create ${option}\` was removed in 1.0.0; ${ACCOUNT_CREATE}, once the environment exists`,
      ],
      [
        'project env update',
        option,
        `\`project env update ${option}\` was removed in 1.0.0; ${ACCOUNT_UPDATE}`,
      ],
    ]),
    ...['--sign-in', '--otp-channel', '--session-ttl'].map(option => [
      'project env create',
      option,
      `\`project env create ${option}\` was removed in 1.0.0; ${ACCOUNT_SIGN_IN}, once the environment exists`,
    ]),
    [
      'project env update',
      '--clear-credentials',
      '`project env update --clear-credentials` was removed in 1.0.0; remove the account from the environment: testsprite project account delete <account> --env <name> --confirm',
    ],
    ...['project create', 'project update'].map(command => [
      command,
      '--skip-preflight',
      `\`${command} --skip-preflight\` was removed in 0.17.0; there is no replacement: a project takes no address, and saving an environment never depends on its port answering, so drop the option`,
    ]),
    ...[
      ['project create', '--test-id-attributes'],
      ['project update', '--test-id-attributes'],
      ['project update', '--clear-test-id-attributes'],
    ].map(([command, option]) => [
      command,
      option,
      `\`${command} ${option}\` was removed in 0.20.0; there is no replacement: the CLI no longer sets a project's test-id attributes, so drop the option`,
    ]),
    ...['run', 'ci run'].map(command => [
      command,
      '--max-concurrency',
      `\`${command} --max-concurrency\` was removed in 1.0.0; the limit of tests in flight at once belongs to the environment: testsprite project env update <name> --max-concurrency <n> (a tunnel runs at most 5)`,
    ]),
    [
      'project create',
      '--instruction',
      '`project create --instruction` was removed in 1.0.0; instructions are a project setting: testsprite project settings set --project <project-id> --instruction <text> (or --instruction-file <path>), once the project exists',
    ],
    [
      'project update',
      '--instruction',
      '`project update --instruction` was removed in 1.0.0; instructions are a project setting: testsprite project settings set --project <project-id> --instruction <text> (or --instruction-file <path>)',
    ],
    ...['--status', '--env', '--created-from'].map(option => [
      'test list',
      option,
      `\`test list ${option}\` was removed in 0.17.0; ${NO_RESULT}`,
    ]),
  ])('%j %j', (command, option, pointer) => {
    expect(removedOptionPointer(command!, `error: unknown option '${option}'\n`)).toBe(pointer);
  });

  it.each(['setup', 'project list', 'schedule delete', 'run wait', 'usage', 'skills install'])(
    '`%s --dry-run`: removed there, with the commands that still preview',
    command => {
      const pointer = removedOptionPointer(command, "error: unknown option '--dry-run'\n");
      expect(pointer).toBe(
        `\`${command} --dry-run\` was removed in 0.19.0; \`--dry-run\` now previews only ` +
          'testsprite run, testsprite ci run, testsprite project delete, testsprite testlist delete, ' +
          'testsprite project env delete',
      );
    },
  );

  it.each([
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
  ])('`%s --idempotency-key`: removed', command => {
    const pointer = `\`${command} --idempotency-key\` was removed in 0.19.0; drop the option`;
    expect(removedOptionPointer(command, "error: unknown option '--idempotency-key'\n")).toBe(
      pointer,
    );
    // Given as `--idempotency-key=<value>`, the value stays out of the line.
    expect(
      removedOptionPointer(command, "error: unknown option '--idempotency-key=my-key-123'\n"),
    ).toBe(pointer);
  });

  it.each(['project list', 'run wait', 'usage'])(
    '`%s --idempotency-key`: never took it, so no pointer',
    command => {
      expect(
        removedOptionPointer(command, "error: unknown option '--idempotency-key'\n"),
      ).toBeUndefined();
    },
  );

  it('`--dry-run` before the command: no longer global, so it goes after the command', () => {
    const pointer = removedOptionPointer('', "error: unknown option '--dry-run'\n");
    expect(pointer).toContain('is no longer a global option; put it after the command it previews');
    expect(pointer).toContain('testsprite project delete');
  });

  it('reads the option name and never the value given with it', () => {
    const pointer = removedOptionPointer(
      'project create',
      "error: unknown option '--password=hunter2'\n",
    );
    expect(pointer).toBe(
      `\`project create --password\` was removed in 0.17.0; ${ACCOUNT_CREATE}, once the project has an environment`,
    );
    expect(
      removedOptionPointer('project update', "error: unknown option '--password=[REDACTED]'\n"),
    ).toBe(`\`project update --password\` was removed in 0.17.0; ${ACCOUNT_UPDATE}`);
    expect(
      removedOptionPointer('project env create', "error: unknown option '--password=hunter2'\n"),
    ).toBe(
      `\`project env create --password\` was removed in 1.0.0; ${ACCOUNT_CREATE}, once the environment exists`,
    );
  });

  it.each([
    ['run', "error: unknown option '--bogus'\n"],
    ['run wait', "error: unknown option '--all'\n"],
    ['project env create', "error: unknown option '--all'\n"],
    ['project update', "error: unknown option '--description'\n"],
    ['run wait', "error: unknown option '--status'\n"],
    ['project create', "error: unknown option '--urls'\n"],
    ['project create', "error: unknown command 'url'\n"],
    ['project create', "error: missing required argument 'project-id'\n"],
    ['', "error: unknown option '--all'\n"],
  ])('%j %j has no pointer', (command, message) => {
    expect(removedOptionPointer(command, message)).toBeUndefined();
  });
});

describe('removedArgumentPointer', () => {
  const WAYS =
    'the project is --project <id>, TESTSPRITE_PROJECT_ID, or the one last used in this folder';

  it.each([
    [
      'project env list',
      `\`project env list <project-id>\` was removed in 0.19.0; ${WAYS}: testsprite project env list --project <project-id>`,
    ],
    [
      'project env get',
      `\`project env get <project-id> <name>\` was removed in 0.19.0; ${WAYS}: testsprite project env get <name> --project <project-id>`,
    ],
    [
      'project env create',
      `\`project env create <project-id>\` was removed in 0.19.0; ${WAYS}: testsprite project env create --project <project-id>`,
    ],
    [
      'project env update',
      `\`project env update <project-id> <name>\` was removed in 0.19.0; ${WAYS}: testsprite project env update <name> --project <project-id>`,
    ],
    [
      'project env delete',
      `\`project env delete <project-id> <name>\` was removed in 0.19.0; ${WAYS}: testsprite project env delete <name> --project <project-id>`,
    ],
    [
      'project env set-default',
      `\`project env set-default <project-id> <name>\` was removed in 0.19.0; ${WAYS}: testsprite project env set-default <name> --project <project-id>`,
    ],
  ])('%j given one argument too many', (command, pointer) => {
    expect(removedArgumentPointer(command)).toBe(pointer);
    expect(pointer).not.toContain('\n');
  });

  it.each(['project env', 'project env bogus', 'project env get extra', 'project get', 'run', ''])(
    '%j has no pointer',
    command => {
      expect(removedArgumentPointer(command)).toBeUndefined();
    },
  );
});

describe('the options removed in 0.19.0', () => {
  const LOOPBACK =
    "the address is --url: testsprite project env create --name local --url http://localhost:<port> (127.0.0.1 or [::1] for another loopback host; the app's entry path may follow)";
  const LOOPBACK_UPDATE = LOOPBACK.replace('create --name local', 'update <name>');

  it.each([
    [
      'project env create',
      '--local',
      `\`project env create --local\` was removed in 0.19.0; ${LOOPBACK}`,
    ],
    [
      'project env create',
      '--local-host',
      `\`project env create --local-host\` was removed in 0.19.0; ${LOOPBACK}`,
    ],
    [
      'project env update',
      '--local',
      `\`project env update --local\` was removed in 0.19.0; ${LOOPBACK_UPDATE}`,
    ],
    [
      'project env update',
      '--local-host',
      `\`project env update --local-host\` was removed in 0.19.0; ${LOOPBACK_UPDATE}`,
    ],
    [
      'run',
      '--skip-preflight',
      '`run --skip-preflight` was removed in 0.19.0; there is no replacement: the check that the app is listening always runs, so start the app first and drop the option',
    ],
    ...['project env create', 'project env update'].map(command => [
      command,
      '--skip-preflight',
      `\`${command} --skip-preflight\` was removed in 0.19.0; there is no replacement: an environment is saved whether or not its port answers, with a warning when it does not, so drop the option`,
    ]),
    [
      'ci run',
      '--skip-preflight',
      '`ci run --skip-preflight` was removed in 0.19.0; there is no replacement: the check that --target-url answers always runs, so wait until the preview is up (--wait-for-status <name>) and drop the option',
    ],
    [
      'run',
      '--no-cancel-on-interrupt',
      '`run --no-cancel-on-interrupt` was removed in 0.19.0; there is no replacement: when a tunnel this command opened closes, the CLI asks the server to cancel the runs still using it and reports the outcome, so drop the option',
    ],
  ])('%j %j', (command, option, pointer) => {
    expect(removedOptionPointer(command, `error: unknown option '${option}'\n`)).toBe(pointer);
    expect(pointer).not.toContain('\n');
  });
});
