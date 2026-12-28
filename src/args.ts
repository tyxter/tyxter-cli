import type { AuthStatusOptions } from './auth.js';
import type { CredentialOptions } from './credentials.js';
import type { DoctorOptions } from './doctor.js';
import type { ResendListenEventOptions } from './events.js';
import type { RunListenerOptions } from './listener.js';
import type { TailWebhookLogsOptions } from './logs.js';
import type { CheckpointOptions } from './checkpoint.js';
import type { CompleteLoginOptions, LoginOptions } from './login.js';
import { isLoginId } from './login-file.js';
import type { EnvironmentKind } from './schemas.js';
import type { SimulateInboundOptions } from './simulate.js';
import { DEFAULT_STATE_DIR } from './state.js';
import type { StatusOptions } from './status.js';
import type { TourOptions } from './tour.js';

export const DEFAULT_API_URL = 'https://api.tyxter.com';
export const DEFAULT_APP_URL = 'https://tyxter.com';

export type CliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'listen'; options: CliListenOptions }
  | { kind: 'listen-production'; options: CliProductionListenOptions }
  | { kind: 'print-secret'; options: CliPrintSecretOptions }
  | { kind: 'checkpoint'; options: CliCheckpointOptions }
  | { kind: 'simulate-inbound'; options: CliSimulateInboundOptions }
  | { kind: 'events-resend'; options: CliEventsResendOptions }
  | { kind: 'logs-tail'; options: CliLogsTailOptions }
  | { kind: 'tour'; options: CliTourOptions }
  | { kind: 'doctor'; options: CliDoctorOptions }
  | { kind: 'status'; options: CliStatusOptions }
  | { kind: 'login'; options: LoginOptions }
  | { kind: 'login-background'; options: LoginOptions; id: string }
  | { kind: 'login-complete'; options: CompleteLoginOptions }
  | { kind: 'logout'; options: SignInChoice }
  | { kind: 'auth-status'; options: AuthStatusOptions & { json: boolean } }
  | { kind: 'auth-token'; options: SignInChoice };

export interface SignInChoice extends Pick<CredentialOptions, 'signInProfile'> {
  readonly environment: EnvironmentKind;
}

/**
 * A command's options with the credential still open: no key means the stored
 * sign-in, and then the API address only if the caller named one.
 */
type WithCredential<T> = Omit<T, 'apiKey' | 'apiUrl' | 'fetchFn'> & CredentialOptions;

export interface CliListenOptions
  extends WithCredential<Omit<RunListenerOptions, 'signingSecret'>> {
  readonly signingSecret?: string;
  readonly fromNow: boolean;
  readonly stateDir: string;
  readonly json: boolean;
}

export interface CliProductionListenOptions
  extends WithCredential<Omit<RunListenerOptions, 'listenSessionId' | 'signingSecret'>> {
  readonly signingSecret?: string;
  readonly stateDir: string;
  readonly json: boolean;
  readonly ttlSeconds: number;
  readonly reason?: string;
}

export interface CliCheckpointOptions extends WithCredential<CheckpointOptions> {
  readonly signingSecret?: string;
  readonly stateDir: string;
  readonly json: boolean;
}

export interface CliPrintSecretOptions {
  readonly signingSecret?: string;
  readonly stateDir: string;
}

export interface CliSimulateInboundOptions extends WithCredential<SimulateInboundOptions> {
  readonly json: boolean;
}

export interface CliEventsResendOptions
  extends WithCredential<Omit<ResendListenEventOptions, 'signingSecret'>> {
  readonly signingSecret?: string;
  readonly stateDir: string;
  readonly json: boolean;
}

export interface CliLogsTailOptions extends WithCredential<TailWebhookLogsOptions> {
  readonly json: boolean;
}

export interface CliTourOptions extends WithCredential<Omit<TourOptions, 'signingSecret'>> {
  readonly signingSecret?: string;
  readonly stateDir: string;
  readonly json: boolean;
}

export interface CliDoctorOptions extends WithCredential<DoctorOptions> {
  readonly json: boolean;
}

export interface CliStatusOptions extends StatusOptions {
  readonly json: boolean;
}

interface ParsedArgs {
  readonly positionals: string[];
  readonly options: Record<string, string | boolean>;
}

/** `configDir` applies to every sign-in the command reads or writes. */
export function parseCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): CliCommand & { readonly configDir?: string } {
  const parsed = parseArgs(argv);
  const command = parseCommand(parsed, env);
  const configDir = parsed.options['config-dir'];
  return configDir === undefined ? command : { ...command, configDir: String(configDir) };
}

function parseCommand(parsed: ParsedArgs, env: NodeJS.ProcessEnv): CliCommand {
  const [command = 'listen', subcommand] = parsed.positionals;
  if (
    command === 'help' ||
    command === '-h' ||
    booleanOption(parsed, 'help') ||
    booleanOption(parsed, 'h')
  ) {
    return { kind: 'help' };
  }

  if (booleanOption(parsed, 'version')) return { kind: 'version' };
  validateCommand(parsed);

  if (command === 'listen') {
    if (subcommand === 'prod' || subcommand === 'production') {
      const eventFilter = eventFilterOptions(parsed, env);
      return {
        kind: 'listen-production',
        options: {
          ...credentialOptions(parsed, env),
          forwardTo: requiredString(parsed, env, 'forward-to', 'TYXTER_WEBHOOK_FORWARD_URL'),
          signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
          ...eventFilter,
          waitMs: boundedNumberOption(parsed, env, 'wait-ms', 'TYXTER_WEBHOOK_WAIT_MS', 25_000, {
            min: 0,
            max: 25_000,
          }),
          limit: numberOption(parsed, env, 'limit', 'TYXTER_WEBHOOK_LIMIT', 20),
          pollIntervalMs: numberOption(
            parsed,
            env,
            'poll-interval-ms',
            'TYXTER_WEBHOOK_POLL_INTERVAL_MS',
            1_000,
          ),
          maxPollIntervalMs: numberOption(
            parsed,
            env,
            'max-poll-interval-ms',
            'TYXTER_WEBHOOK_MAX_POLL_INTERVAL_MS',
            30_000,
          ),
          once: booleanOption(parsed, 'once'),
          stateDir: stateDirOption(parsed, env),
          json: booleanOption(parsed, 'json'),
          ttlSeconds: boundedNumberOption(
            parsed,
            env,
            'ttl-seconds',
            'TYXTER_WEBHOOK_LISTEN_TTL_SECONDS',
            300,
            { min: 30, max: 300 },
          ),
          reason:
            stringOption(parsed, env, 'reason', 'TYXTER_WEBHOOK_LISTEN_REASON') ??
            'tyxter-cli production listen',
        },
      };
    }
    if (booleanOption(parsed, 'print-secret')) {
      return {
        kind: 'print-secret',
        options: {
          signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
          stateDir: stateDirOption(parsed, env),
        },
      };
    }
    const eventFilter = eventFilterOptions(parsed, env);
    return {
      kind: 'listen',
      options: {
        ...credentialOptions(parsed, env),
        forwardTo: requiredString(parsed, env, 'forward-to', 'TYXTER_WEBHOOK_FORWARD_URL'),
        signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
        cursor: stringOption(parsed, env, 'cursor', 'TYXTER_WEBHOOK_CURSOR'),
        ...eventFilter,
        waitMs: boundedNumberOption(parsed, env, 'wait-ms', 'TYXTER_WEBHOOK_WAIT_MS', 25_000, {
          min: 0,
          max: 25_000,
        }),
        limit: numberOption(parsed, env, 'limit', 'TYXTER_WEBHOOK_LIMIT', 20),
        pollIntervalMs: numberOption(
          parsed,
          env,
          'poll-interval-ms',
          'TYXTER_WEBHOOK_POLL_INTERVAL_MS',
          1_000,
        ),
        maxPollIntervalMs: numberOption(
          parsed,
          env,
          'max-poll-interval-ms',
          'TYXTER_WEBHOOK_MAX_POLL_INTERVAL_MS',
          30_000,
        ),
        once: booleanOption(parsed, 'once'),
        fromNow: booleanOption(parsed, 'from-now'),
        stateDir: stateDirOption(parsed, env),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'checkpoint') {
    const eventFilter = eventFilterOptions(parsed, env);
    return {
      kind: 'checkpoint',
      options: {
        ...credentialOptions(parsed, env),
        signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
        cursor: stringOption(parsed, env, 'cursor', 'TYXTER_WEBHOOK_CURSOR'),
        ...eventFilter,
        limit: numberOption(parsed, env, 'limit', 'TYXTER_WEBHOOK_LIMIT', 100),
        stateDir: stateDirOption(parsed, env),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'simulate' && subcommand === 'inbound') {
    return {
      kind: 'simulate-inbound',
      options: {
        ...credentialOptions(parsed, env),
        channel: channelOption(parsed, env),
        from: requiredString(parsed, env, 'from', 'TYXTER_SIMULATE_FROM'),
        to: requiredString(parsed, env, 'to', 'TYXTER_SIMULATE_TO'),
        body: stringOption(parsed, env, 'body', 'TYXTER_SIMULATE_BODY') ?? 'Hello from Tyxter',
        traceId: stringOption(parsed, env, 'trace-id', 'TYXTER_TRACE_ID'),
        idempotencyKey: stringOption(parsed, env, 'idempotency-key', 'TYXTER_IDEMPOTENCY_KEY'),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'events' && subcommand === 'resend') {
    const eventId = parsed.positionals[2];
    if (!eventId) throw new Error('Missing event id for events resend.');
    return {
      kind: 'events-resend',
      options: {
        ...credentialOptions(parsed, env),
        eventId,
        forwardTo: requiredString(parsed, env, 'forward-to', 'TYXTER_WEBHOOK_FORWARD_URL'),
        signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
        stateDir: stateDirOption(parsed, env),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'logs' && subcommand === 'tail') {
    const eventFilter = eventFilterOptions(parsed, env);
    return {
      kind: 'logs-tail',
      options: {
        ...credentialOptions(parsed, env),
        ...eventFilter,
        status: statusOption(parsed),
        last: boundedNumberOption(parsed, env, 'last', 'TYXTER_LOGS_LAST', 0, {
          min: 0,
          max: 100,
        }),
        pollIntervalMs: numberOption(
          parsed,
          env,
          'poll-interval-ms',
          'TYXTER_WEBHOOK_POLL_INTERVAL_MS',
          1_000,
        ),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'tour') {
    return {
      kind: 'tour',
      options: {
        ...credentialOptions(parsed, env),
        forwardTo: requiredString(parsed, env, 'forward-to', 'TYXTER_WEBHOOK_FORWARD_URL'),
        signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
        stateDir: stateDirOption(parsed, env),
        channel: channelOption(parsed, env),
        from: requiredString(parsed, env, 'from', 'TYXTER_SIMULATE_FROM'),
        to: requiredString(parsed, env, 'to', 'TYXTER_SIMULATE_TO'),
        body: stringOption(parsed, env, 'body', 'TYXTER_SIMULATE_BODY') ?? 'Hello from Tyxter',
        cursor: stringOption(parsed, env, 'cursor', 'TYXTER_WEBHOOK_CURSOR'),
        traceId: stringOption(parsed, env, 'trace-id', 'TYXTER_TRACE_ID'),
        idempotencyKey: stringOption(parsed, env, 'idempotency-key', 'TYXTER_IDEMPOTENCY_KEY'),
        pollAttempts: numberOption(parsed, env, 'poll-attempts', 'TYXTER_TOUR_POLL_ATTEMPTS', 5),
        pollIntervalMs: numberOption(
          parsed,
          env,
          'poll-interval-ms',
          'TYXTER_WEBHOOK_POLL_INTERVAL_MS',
          1_000,
        ),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'doctor') {
    return {
      kind: 'doctor',
      options: {
        ...credentialOptions(parsed, env),
        forwardTo: requiredString(parsed, env, 'forward-to', 'TYXTER_WEBHOOK_FORWARD_URL'),
        signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
        stateDir: stateDirOption(parsed, env),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'status') {
    if (booleanOption(parsed, 'print-secret')) {
      return {
        kind: 'print-secret',
        options: {
          signingSecret: stringOption(parsed, env, 'secret', 'TYXTER_WEBHOOK_SECRET'),
          stateDir: stateDirOption(parsed, env),
        },
      };
    }
    return {
      kind: 'status',
      options: {
        stateDir: stateDirOption(parsed, env),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'login') return loginOptions(parsed, env);

  if (command === 'logout') return { kind: 'logout', options: signInChoice(parsed) };

  if (command === 'auth' && subcommand === 'status') {
    const options = credentialOptions(parsed, env);
    return {
      kind: 'auth-status',
      options: {
        ...options,
        appUrl: originOption(parsed, env, 'app-url', 'TYXTER_APP_URL'),
        ...(options.apiKey
          ? { keySource: parsed.options['api-key'] ? '--api-key' : 'TYXTER_API_KEY' }
          : {}),
        json: booleanOption(parsed, 'json'),
      },
    };
  }

  if (command === 'auth' && subcommand === 'token') {
    return { kind: 'auth-token', options: signInChoice(parsed) };
  }

  throw new Error(`Unknown command: ${parsed.positionals.join(' ')}`);
}

function loginOptions(parsed: ParsedArgs, env: NodeJS.ProcessEnv): CliCommand {
  const json = booleanOption(parsed, 'json');
  const { complete, code, background } = parsed.options;
  for (const [flag, id] of Object.entries({ complete, background })) {
    if (id !== undefined && !isLoginId(String(id))) {
      throw new Error(`--${flag} must be the id that login --json printed.`);
    }
  }
  if (complete === undefined) {
    if (code !== undefined) throw new Error('--code needs --complete <id>.');
    const options: LoginOptions = {
      ...signInChoice(parsed),
      apiUrl: originOption(parsed, env, 'api-url', 'TYXTER_API_URL') ?? DEFAULT_API_URL,
      appUrl: originOption(parsed, env, 'app-url', 'TYXTER_APP_URL') ?? DEFAULT_APP_URL,
      noBrowser: booleanOption(parsed, 'no-browser'),
      json,
    };
    return background === undefined
      ? { kind: 'login', options }
      : { kind: 'login-background', options, id: String(background) };
  }
  // The login it finishes already has these.
  for (const flag of ['sandbox', 'no-browser', 'profile', 'api-url', 'app-url', 'background']) {
    if (parsed.options[flag] !== undefined) {
      throw new Error(`--${flag} cannot be used with --complete.`);
    }
  }
  return {
    kind: 'login-complete',
    options: {
      id: String(complete),
      code: code === undefined ? undefined : String(code),
      json,
    },
  };
}

export function helpText(): string {
  return [
    'Tyxter CLI',
    '',
    'Usage:',
    '  tyxter --version',
    '  tyxter login [--sandbox] [--no-browser] [--profile <name>] [--json]',
    '  tyxter login --complete <id> [--code <code>]',
    '  tyxter logout [--sandbox]',
    '  tyxter auth status [--json]',
    '  tyxter auth token [--sandbox]',
    '  tyxter listen --api-key <tx_sandbox_...> --forward-to <url>',
    '  tyxter listen prod --api-key <tx_live_...> --forward-to <url> [--ttl-seconds 300]',
    '  tyxter listen --from-now --api-key <tx_sandbox_...> --forward-to <url>',
    '  tyxter listen --events "message.received,message.delivered" --api-key <tx_sandbox_...> --forward-to <url>',
    '  tyxter listen --print-secret',
    '  tyxter listen --wait-ms 25000 --api-key <tx_sandbox_...> --forward-to <url>',
    '  tyxter checkpoint --api-key <tx_sandbox_...>',
    '  tyxter events resend <event_id> --api-key <tx_sandbox_...> --forward-to <url>',
    '  tyxter logs tail --api-key <tx_sandbox_...> --events message.received --json',
    '  tyxter simulate inbound --api-key <tx_sandbox_...> --from <identity> --to <identity> [--channel whatsapp|instagram]',
    '  tyxter tour --api-key <tx_sandbox_...> --forward-to <url> --from <identity> --to <identity> [--channel whatsapp|instagram]',
    '  tyxter doctor --api-key <tx_sandbox_...> --forward-to <url>',
    '  tyxter status',
    '  tyxter status --print-secret',
    '',
    'Every command that takes --api-key also works without one after tyxter login:',
    'listen prod uses the production sign-in and the other commands the one of login --sandbox.',
    'A key is used before a sign-in.',
    '',
    'Sandbox keys stop simulating messages on January 19, 2027: simulate inbound and tour',
    'are then refused, and listen reads production events. https://tyxter.com/docs/sandbox',
    '',
    'Options:',
    '  --sandbox           Sign in to sandbox instead of production',
    '  --no-browser        Approve in any browser and paste the code it shows',
    '  --app-url <url>     Dashboard address for --no-browser',
    '  --profile <name>    Stored sign-in to use or to log in to',
    '  --config-dir <path> Directory of the stored sign-ins',
    '  --state-dir <path>  Shared local signing state (also used by tour)',
    '  --json              JSON output (JSON Lines for streaming commands)',
    '  --help, -h          Show help',
    '  --version, -V       Show the package version',
    '',
    'Environment:',
    `  TYXTER_API_URL=${DEFAULT_API_URL}`,
    '  TYXTER_API_KEY=tx_sandbox_...',
    `  TYXTER_APP_URL=${DEFAULT_APP_URL}`,
    '  TYXTER_PROFILE=<name>            Same as --profile, which wins',
    '  TYXTER_CONFIG_DIR=<path>         Same as --config-dir, which wins',
    '  TYXTER_WEBHOOK_FORWARD_URL=http://host.docker.internal:4242/webhooks/tyxter',
    '  TYXTER_WEBHOOK_SECRET=whsec_listen_...',
    '  TYXTER_WEBHOOK_EVENTS=message.received,message.delivered',
    '  TYXTER_WEBHOOK_LISTEN_TTL_SECONDS=300',
    '  TYXTER_SIMULATE_CHANNEL=whatsapp',
    '  TYXTER_WEBHOOK_WAIT_MS=25000',
    '  TYXTER_WEBHOOK_MAX_POLL_INTERVAL_MS=30000',
    '  TYXTER_CLI_STATE_DIR=/data',
  ].join('\n');
}

const BOOLEAN_FLAGS = new Set([
  'help', 'h', 'version', 'once', 'from-now', 'json', 'print-secret', 'sandbox', 'no-browser',
]);
const SIGN_IN_FLAGS = ['profile', 'config-dir'];
const COMMON_FLAGS = ['api-url', 'api-key', 'json', ...SIGN_IN_FLAGS];
const STATE_FLAGS = ['secret', 'state-dir'];
const FILTER_FLAGS = ['event-type', 'events'];
const TIMING_FLAGS = ['poll-interval-ms', 'max-poll-interval-ms', 'wait-ms', 'limit'];
const SIMULATE_FLAGS = ['from', 'to', 'body', 'channel', 'trace-id', 'idempotency-key'];
/** The flags each command accepts, also for the commands that `command.ts` writes. */
export const COMMAND_FLAGS: Record<string, readonly string[]> = {
  listen: [
    ...COMMON_FLAGS, ...STATE_FLAGS, ...FILTER_FLAGS, ...TIMING_FLAGS,
    'forward-to', 'cursor', 'once', 'from-now', 'print-secret',
  ],
  'listen prod': [
    ...COMMON_FLAGS, ...STATE_FLAGS, ...FILTER_FLAGS, ...TIMING_FLAGS,
    'forward-to', 'once', 'ttl-seconds', 'reason',
  ],
  checkpoint: [...COMMON_FLAGS, ...STATE_FLAGS, ...FILTER_FLAGS, 'cursor', 'limit'],
  'simulate inbound': [...COMMON_FLAGS, ...SIMULATE_FLAGS],
  'events resend': [...COMMON_FLAGS, ...STATE_FLAGS, 'forward-to'],
  'logs tail': [...COMMON_FLAGS, ...FILTER_FLAGS, 'status', 'last', 'poll-interval-ms'],
  tour: [
    ...COMMON_FLAGS, ...STATE_FLAGS, ...SIMULATE_FLAGS,
    'forward-to', 'cursor', 'poll-attempts', 'poll-interval-ms',
  ],
  doctor: [...COMMON_FLAGS, ...STATE_FLAGS, 'forward-to'],
  status: [...STATE_FLAGS, 'json', 'print-secret'],
  // `background` is what login passes to the process it leaves behind.
  login: [
    ...SIGN_IN_FLAGS, 'sandbox', 'no-browser', 'json', 'api-url', 'app-url', 'complete', 'code',
    'background',
  ],
  logout: [...SIGN_IN_FLAGS, 'sandbox'],
  // `app-url` is for the login it suggests.
  'auth status': [...COMMON_FLAGS, 'app-url'],
  'auth token': [...SIGN_IN_FLAGS, 'sandbox'],
};
const KNOWN_FLAGS = new Set([...BOOLEAN_FLAGS, ...Object.values(COMMAND_FLAGS).flat()]);
const BOOLEAN_VALUES = ['1', '0', 'true', 'false', 'yes', 'no', 'on', 'off'];

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '-V') {
      options[arg === '-h' ? 'help' : 'version'] = true;
      continue;
    }
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    const [flag, ...parts] = arg.slice(2).split('=');
    if (!KNOWN_FLAGS.has(flag)) throw new Error(`Unknown option: --${flag}`);
    const inline = parts.length > 0 ? parts.join('=') : undefined;
    const next = argv[i + 1];
    if (BOOLEAN_FLAGS.has(flag)) {
      const value = inline ?? (
        next && BOOLEAN_VALUES.includes(next.toLowerCase()) ? argv[++i] : undefined
      );
      if (value !== undefined && !BOOLEAN_VALUES.includes(value.toLowerCase())) {
        throw new Error(`--${flag} must be a boolean`);
      }
      options[flag] = value ?? true;
    } else {
      const value = inline ?? (next && !next.startsWith('-') ? argv[++i] : undefined);
      if (value === undefined || value.length === 0) throw new Error(`Missing value for --${flag}`);
      options[flag] = value;
    }
  }
  return { positionals, options };
}

function validateCommand(parsed: ParsedArgs): void {
  const [command = 'listen', subcommand] = parsed.positionals;
  let key = command;
  let count = 1;
  if (command === 'listen' && subcommand) {
    if (subcommand !== 'prod' && subcommand !== 'production') {
      throw new Error(`Unknown listen mode: ${subcommand}`);
    }
    key = 'listen prod';
    count = 2;
  } else if (['simulate', 'events', 'logs', 'auth'].includes(command)) {
    key = `${command} ${subcommand ?? ''}`;
    count = command === 'events' ? 3 : 2;
  }
  const allowed = COMMAND_FLAGS[key];
  if (!allowed) throw new Error(`Unknown command: ${parsed.positionals.join(' ')}`);
  if (parsed.positionals.length > count) throw new Error('Unexpected positional arguments');
  for (const flag of Object.keys(parsed.options)) {
    if (!['help', 'h', 'version'].includes(flag) && !allowed.includes(flag)) {
      throw new Error(`--${flag} is not supported by ${key}`);
    }
  }
}

/** The key, or nothing: the command then looks for a stored sign-in. */
function credentialOptions(parsed: ParsedArgs, env: NodeJS.ProcessEnv): CredentialOptions {
  const apiUrl = stringOption(parsed, env, 'api-url', 'TYXTER_API_URL');
  const apiKey = stringOption(parsed, env, 'api-key', 'TYXTER_API_KEY');
  const { signInProfile } = signInChoice(parsed);
  if (!apiKey) return { apiUrl, signInProfile };
  // Only `auth status` shows both. Another command would leave the profile unused.
  if (signInProfile && parsed.positionals[0] !== 'auth') {
    throw new Error(
      '--profile names a stored sign-in, and an API key is used before one. Remove --profile, or the key (--api-key or TYXTER_API_KEY).',
    );
  }
  return { apiKey, apiUrl: apiUrl ?? DEFAULT_API_URL, signInProfile };
}

function signInChoice(parsed: ParsedArgs): SignInChoice {
  const { profile } = parsed.options;
  return {
    environment: booleanOption(parsed, 'sandbox') ? 'sandbox' : 'production',
    ...(profile === undefined ? {} : { signInProfile: String(profile) }),
  };
}

/** The sign-in endpoints live at the origin, so a path would be dropped without a word. */
function originOption(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  flag: string,
  envKey: string,
): string | undefined {
  const value = stringOption(parsed, env, flag, envKey);
  if (!value) return undefined;
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:$/.test(url.protocol) || `${url.pathname}${url.search}${url.hash}` !== '/') {
    throw new Error(`--${flag} must be an http or https address without a path.`);
  }
  return url.origin;
}

function requiredString(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  flag: string,
  envKey: string,
): string {
  const value = stringOption(parsed, env, flag, envKey);
  if (!value) throw new Error(`Missing required --${flag} or ${envKey}.`);
  return value;
}

function channelOption(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
): 'whatsapp' | 'instagram' | undefined {
  const value = stringOption(parsed, env, 'channel', 'TYXTER_SIMULATE_CHANNEL');
  if (value === undefined) return undefined;
  if (value === 'whatsapp' || value === 'instagram') return value;
  throw new Error('Invalid --channel. Expected whatsapp or instagram.');
}

function stringOption(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  flag: string,
  envKey: string,
): string | undefined {
  const value = parsed.options[flag];
  if (typeof value === 'string' && value.length > 0) return value;
  const envValue = env[envKey];
  if (envValue && envValue.length > 0) return envValue;
  return undefined;
}

function numberOption(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  flag: string,
  envKey: string,
  fallback: number,
): number {
  const raw = stringOption(parsed, env, flag, envKey);
  if (!raw) return fallback;
  const parsedNumber = Number(raw);
  if (!Number.isInteger(parsedNumber) || parsedNumber <= 0) {
    throw new Error(`--${flag} must be a positive integer.`);
  }
  return parsedNumber;
}

function boundedNumberOption(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  flag: string,
  envKey: string,
  fallback: number,
  bounds: { min: number; max: number },
): number {
  const raw = stringOption(parsed, env, flag, envKey);
  if (!raw) return fallback;
  const parsedNumber = Number(raw);
  if (
    !Number.isInteger(parsedNumber) ||
    parsedNumber < bounds.min ||
    parsedNumber > bounds.max
  ) {
    throw new Error(`--${flag} must be an integer from ${bounds.min} to ${bounds.max}.`);
  }
  return parsedNumber;
}

function eventFilterOptions(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
): { eventType?: string; eventTypes?: string[] } {
  const eventType = stringOption(parsed, env, 'event-type', 'TYXTER_WEBHOOK_EVENT_TYPE');
  const eventTypesRaw = stringOption(parsed, env, 'events', 'TYXTER_WEBHOOK_EVENTS');
  if (eventType && eventTypesRaw) {
    throw new Error('--event-type and --events cannot be used together.');
  }
  if (!eventTypesRaw) return eventType ? { eventType } : {};
  const eventTypes = eventTypesRaw.split(',').map((value) => value.trim());
  if (eventTypes.length === 0 || eventTypes.some((value) => value.length === 0)) {
    throw new Error('--events must be a comma-separated list of event types.');
  }
  return { eventTypes: [...new Set(eventTypes)] };
}

function statusOption(
  parsed: ParsedArgs,
): 'pending' | 'delivered' | 'failed' | undefined {
  const raw = parsed.options.status;
  if (raw === undefined) return undefined;
  if (raw !== 'pending' && raw !== 'delivered' && raw !== 'failed') {
    throw new Error('--status must be pending, delivered, or failed.');
  }
  return raw;
}

function booleanOption(parsed: ParsedArgs, flag: string): boolean {
  const value = parsed.options[flag];
  if (value === undefined) return false;
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function stateDirOption(parsed: ParsedArgs, env: NodeJS.ProcessEnv): string {
  return (
    stringOption(parsed, env, 'state-dir', 'TYXTER_CLI_STATE_DIR') ??
    stringOption(parsed, env, 'state-dir', 'TYXTER_LISTENER_STATE_DIR') ??
    DEFAULT_STATE_DIR
  );
}
