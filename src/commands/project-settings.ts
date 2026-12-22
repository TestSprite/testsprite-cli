/**
 * `testsprite project settings <verb>`: what holds for every run of a project
 * and for its agent. Each setting is one key of `/projects/{id}/settings`; the
 * server owns every rule, and an omitted key keeps its value.
 *
 * What belongs to one environment (its URL, accounts and sign-in) is
 * `project env`.
 */
import { Command } from 'commander';
import type { CommonOptions } from '../lib/client-factory.js';
import { ApiError, localValidationError } from '../lib/errors.js';
import { describeDevice, parseDeviceFlag, type ExecutionDevice } from '../lib/execution-device.js';
import { GLOBAL_OPTS_HINT } from '../lib/output.js';
import { CLI_PROJECT_SETTINGS_SCHEMA } from '../lib/response-schemas.js';
import { readSecretFileGuarded } from '../lib/secret-file.js';
import { PROJECT_OPTION_HELP } from '../lib/conversation/context.js';
import type { ProjectDeps } from './project.js';
import {
  makeClient,
  makeOutput,
  projectOf,
  resolveCommonOptions,
  unsupportedServer,
} from './project-env.js';

export const SETTING_KEYS = ['instruction', 'login-once', 'device'] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

/** `GET|PATCH /projects/{id}/settings`. */
export interface CliProjectSettings {
  projectId: string;
  type: 'frontend' | 'backend';
  instruction: string | null;
  /** `locked`: an environment signs in with a one-time code, so it cannot be turned off. Null on a backend project. */
  loginOnce: { enabled: boolean; locked: boolean } | null;
  /** The device runs use, the default when the project set none. Null on a backend project. */
  device: ExecutionDevice | null;
}

export interface SettingsPatch {
  instruction?: string | null;
  loginOnce?: boolean;
  device?: ExecutionDevice | null;
}

type ProjectOptions = CommonOptions & { projectId: string };

function settingsPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/settings`;
}

/** A server without the route answers its router's 404, which names no resource. */
function unlessUnsupported(err: unknown, kind: 'read' | 'write'): unknown {
  return err instanceof ApiError && err.httpStatus === 404 && !err.details.resource
    ? unsupportedServer('project settings', kind)
    : err;
}

export function parseSettingKey(raw: string): SettingKey {
  const key = raw.trim().toLowerCase();
  if ((SETTING_KEYS as readonly string[]).includes(key)) return key as SettingKey;
  throw localValidationError(
    'key',
    `must be one of ${SETTING_KEYS.join(', ')}`,
    SETTING_KEYS,
    'argument',
  );
}

function renderLoginOnce(loginOnce: NonNullable<CliProjectSettings['loginOnce']>): string {
  if (loginOnce.locked) return 'on (always: an environment signs in with a one-time code)';
  return loginOnce.enabled ? 'on' : 'off';
}

function renderSettingsText(settings: CliProjectSettings): string {
  const lines = [
    settings.instruction
      ? `instruction:\n  ${settings.instruction.replaceAll('\n', '\n  ')}`
      : 'instruction: (not set)',
  ];
  if (settings.loginOnce) lines.push(`login-once:  ${renderLoginOnce(settings.loginOnce)}`);
  if (settings.device) lines.push(`device:      ${describeDevice(settings.device)}`);
  return lines.join('\n');
}

function frontendOnly(key: SettingKey): ApiError {
  return localValidationError(key, 'applies to frontend projects only', undefined, 'field');
}

/** One setting on its own: the value alone in text, so it can be piped; under its wire name in JSON. */
function oneSetting(
  settings: CliProjectSettings,
  key: SettingKey,
): { json: Record<string, unknown>; text: string } {
  const { projectId } = settings;
  if (key === 'instruction') {
    return {
      json: { projectId, instruction: settings.instruction },
      text: settings.instruction ?? '',
    };
  }
  if (key === 'login-once') {
    if (!settings.loginOnce) throw frontendOnly(key);
    return {
      json: { projectId, loginOnce: settings.loginOnce },
      text: settings.loginOnce.enabled ? 'on' : 'off',
    };
  }
  if (!settings.device) throw frontendOnly(key);
  return { json: { projectId, device: settings.device }, text: describeDevice(settings.device) };
}

export async function runSettingsGet(
  opts: ProjectOptions & { key?: SettingKey },
  deps: ProjectDeps = {},
): Promise<CliProjectSettings> {
  const { key } = opts;
  const out = makeOutput(opts.output, deps);
  let settings: CliProjectSettings;
  try {
    settings = await makeClient(opts, deps).get<CliProjectSettings>(settingsPath(opts.projectId), {
      schema: CLI_PROJECT_SETTINGS_SCHEMA,
    });
  } catch (err) {
    throw unlessUnsupported(err, 'read');
  }
  if (key === undefined) {
    out.print(settings, data => renderSettingsText(data as CliProjectSettings));
  } else {
    const one = oneSetting(settings, key);
    out.print(one.json, () => one.text);
  }
  return settings;
}

async function writeSettings(
  opts: ProjectOptions,
  patch: SettingsPatch,
  deps: ProjectDeps,
): Promise<CliProjectSettings> {
  const out = makeOutput(opts.output, deps);
  let settings: CliProjectSettings;
  try {
    settings = await makeClient(opts, deps).patch<CliProjectSettings>(
      settingsPath(opts.projectId),
      { body: patch, schema: CLI_PROJECT_SETTINGS_SCHEMA },
    );
  } catch (err) {
    throw unlessUnsupported(err, 'write');
  }
  out.print(settings, data => renderSettingsText(data as CliProjectSettings));
  return settings;
}

export interface SettingsSetFlags {
  instruction?: string;
  instructionFile?: string;
  loginOnce?: string;
  device?: string;
}

function instructionOf(flags: SettingsSetFlags): string | undefined {
  if (flags.instruction !== undefined && flags.instructionFile !== undefined) {
    throw localValidationError('instruction-file', 'cannot be combined with --instruction');
  }
  const flag = flags.instruction !== undefined ? 'instruction' : 'instruction-file';
  const text =
    flags.instructionFile !== undefined
      ? readSecretFileGuarded('instruction-file', flags.instructionFile)
      : flags.instruction?.trim();
  if (text === '') {
    throw localValidationError(
      flag,
      'must not be empty; clear the instructions with `testsprite project settings unset instruction`',
    );
  }
  return text;
}

function loginOnceOf(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw localValidationError('login-once', 'must be on or off', ['on', 'off']);
}

/** The change `project settings set`'s options ask for. Reads `--instruction-file`; makes no request. */
export function settingsPatchOf(flags: SettingsSetFlags): SettingsPatch {
  const instruction = instructionOf(flags);
  const loginOnce = loginOnceOf(flags.loginOnce);
  const device = flags.device === undefined ? undefined : parseDeviceFlag(flags.device);
  const patch: SettingsPatch = {
    ...(instruction !== undefined ? { instruction } : {}),
    ...(loginOnce !== undefined ? { loginOnce } : {}),
    ...(device !== undefined ? { device } : {}),
  };
  if (Object.keys(patch).length === 0) {
    throw localValidationError(
      'instruction',
      'pass at least one of --instruction, --instruction-file, --login-once, --device',
    );
  }
  return patch;
}

export async function runSettingsSet(
  opts: ProjectOptions & { patch: SettingsPatch },
  deps: ProjectDeps = {},
): Promise<CliProjectSettings> {
  return writeSettings(opts, opts.patch, deps);
}

/** What each key goes back to: no instructions, a sign-in for each test, the default device. */
const UNSET: Readonly<Record<SettingKey, SettingsPatch>> = {
  instruction: { instruction: null },
  'login-once': { loginOnce: false },
  device: { device: null },
};

export async function runSettingsUnset(
  opts: ProjectOptions & { keys: SettingKey[] },
  deps: ProjectDeps = {},
): Promise<CliProjectSettings> {
  const patch = Object.assign({}, ...opts.keys.map(key => UNSET[key])) as SettingsPatch;
  return writeSettings(opts, patch, deps);
}

const KEY_LIST = SETTING_KEYS.join(', ');

export function createProjectSettingsCommand(deps: ProjectDeps = {}): Command {
  const settings = new Command('settings')
    .summary("Read and change a project's settings")
    .description(
      "Read and change a project's settings: what holds for every run of the project and for its agent.\n" +
        `The settings are ${KEY_LIST}. login-once and device apply to frontend projects.\n` +
        "An environment's URL, accounts and sign-in are `project env`.",
    );

  settings
    .command('get [key]')
    .summary("Show a project's settings, or one of them")
    .description(
      `Show a project's settings. With a key (${KEY_LIST}), print that setting's value alone.`,
    )
    .allowExcessArguments(false)
    .option('--project <id>', PROJECT_OPTION_HELP)
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (rawKey: string | undefined, cmdOpts: { project?: string }, command: Command) => {
      const common = resolveCommonOptions(command, deps.env);
      const key = rawKey === undefined ? undefined : parseSettingKey(rawKey);
      const projectId = await projectOf(cmdOpts.project, common, deps);
      await runSettingsGet({ ...common, projectId, key }, deps);
    });

  settings
    .command('set')
    .summary('Change one or more settings')
    .description(
      'Change one or more settings. A setting whose option is not given keeps its value.\n' +
        'Go back to a default with `project settings unset <key>`.',
    )
    .allowExcessArguments(false)
    .option('--project <id>', PROJECT_OPTION_HELP)
    .option(
      '--instruction <text>',
      'facts and rules the agent keeps in mind when it explores the app, writes tests or runs them; replaces the current text',
    )
    .option(
      '--instruction-file <path>',
      'read the instructions from a file (exclusive with --instruction)',
    )
    .option(
      '--login-once <on|off>',
      'sign in once at the start of each run and share that session across its tests',
    )
    .option(
      '--device <device>',
      'the device every run and exploration uses: a desktop window as <width>x<height>, or a phone or tablet by name (e.g. iphone-16); larger sizes cost more credits per run',
    )
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (cmdOpts: SettingsSetFlags & { project?: string }, command: Command) => {
      const common = resolveCommonOptions(command, deps.env);
      // The options are checked before the project is looked up, so a mistyped one makes no request.
      const patch = settingsPatchOf(cmdOpts);
      const projectId = await projectOf(cmdOpts.project, common, deps);
      await runSettingsSet({ ...common, projectId, patch }, deps);
    });

  settings
    .command('unset <key...>')
    .summary('Put settings back to their defaults')
    .description(
      `Put one or more settings (${KEY_LIST}) back to their defaults: no instructions, a sign-in for each test, a 1920x1080 desktop window.`,
    )
    .option('--project <id>', PROJECT_OPTION_HELP)
    .addHelpText('after', GLOBAL_OPTS_HINT)
    .action(async (rawKeys: string[], cmdOpts: { project?: string }, command: Command) => {
      const common = resolveCommonOptions(command, deps.env);
      const keys = rawKeys.map(parseSettingKey);
      const projectId = await projectOf(cmdOpts.project, common, deps);
      await runSettingsUnset({ ...common, projectId, keys }, deps);
    });

  return settings;
}
