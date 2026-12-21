import { DEFAULT_LIMITS, MAX_FILES_RANGE, type SnapshotLimits } from '../model/snapshot';
import { duckdbSettingsFromEnv } from '../connections/duckdb';
import { exportFetchFromEnv, exportWritesFromEnv } from '../sql/export';
import { MAX_RUNS } from '../sql/runs';
import { assertSchemaName } from '../store/db';

/** xcube's runtime settings, from `XCUBE_*`. */
export interface XcubeSettings {
  databaseUrl: string;
  /** Schema of xcube's tables, and prefix of its notification channel. */
  schema: string;
  /** `false` only checks the schema is up to date. */
  migrate: boolean;
  /** How often every model's current revision is re-read, as a backstop to notifications. */
  pollIntervalMs: number;
  /** The poll while the notification listener is down. */
  pollIntervalDownMs: number;
  /** How long a replaced revision stays compiled, for requests that pinned it. */
  retireGraceMs: number;
  /** Revisions kept per model. */
  keepRevisions: number;
  limits: SnapshotLimits;
  /** Imports and dry runs that may wait for the compile lane. */
  compileQueue: number;
  compileWaitMs: number;
  /** How long a request naming a newer revision may wait for this instance to switch to it. */
  catchUpMs: number;
  /** How often each instance re-writes its report of each connection it holds a live driver for. */
  connectionHeartbeatMs?: number;
  /** Cube Store's own query timeout, as set on it (`CUBESTORE_QUERY_TIMEOUT`): when a SQL run it runs on ends at the latest. */
  cubeStoreQueryTimeoutMs?: number;
  /** The most SQL runs and exports at once on one instance (`MAX_RUNS` when absent). */
  maxSqlRuns?: number;
  /**
   * What a model's Cube Store SQL run may read beyond its own rollup schema:
   * Cube Store's catalog (`information_schema`, `system`), which names every
   * model's tables (`all`, the default), or nothing (`own`). Another model's
   * rollups are refused either way.
   */
  cubeStoreCatalog?: 'all' | 'own';
  /** Bearer tokens the admin routes accept. */
  adminTokens: string[];
  /** Most models one process keeps state for; a model beyond it is refused. */
  maxModels: number;
  /** Module packing: groups smaller than `packMin` items are packed into modules of at most `packMax`. */
  modules: { packMin: number; packMax: number };
  /** `DEFAULT_TOKENS` when absent. */
  tokens?: TokenSettings;
  /** `DEFAULT_OVERLAYS` when absent. */
  overlays?: OverlaySettings;
  /** xcube's credential keys, which data-source secrets are sealed to; none: connections can't be used. */
  credentials?: { dir: string; kids: string[]; activeKid: string };
}

/** Workspace and proposal overlays. */
export interface OverlaySettings {
  /** How long an overlay lives when its push names no `ttlSeconds`. */
  ttlS: number;
  /** The longest an overlay may live; a push extends it. */
  maxTtlS: number;
  /** The most overlays one model may hold. */
  max: number;
  /** How long an overlay's compiled modules stay once no query uses them. */
  idleMs: number;
  /** The most overlays kept compiled on one instance; the least recently used goes first. */
  maxActive: number;
}

export const DEFAULT_OVERLAYS: OverlaySettings = {
  ttlS: 24 * 3600,
  maxTtlS: 7 * 24 * 3600,
  max: 1000,
  idleMs: 10 * 60 * 1000,
  maxActive: 50,
};

/** How tokens are verified: RS256 user tokens against each model's pushed keys, service tokens against configured ones. */
export interface TokenSettings {
  /** The `aud` a user token names. */
  audience: string;
  /** The `aud` a service token names. */
  serviceAudience: string;
  /** When set, the `iss` a service token names. */
  serviceIssuer?: string;
  /** Clock skew allowed on `exp`, `iat` and `nbf`, in seconds. */
  clockToleranceS: number;
  /** The longest a token may live (`exp - iat`), in seconds. */
  maxLifetimeS: number;
  /**
   * Tokens signed with Cube's API secret (HS256): taken for a model until it
   * has keys (`until-keys`), or never (`off`).
   */
  hs256: 'until-keys' | 'off';
  /** The service credential's public keys: a JWK set, or PEM public keys or certificates. */
  serviceKeys: string;
  /** A file holding them instead, re-read when it changes (a mounted Secret). */
  serviceKeysFile?: string;
  /**
   * No credential serves every model (`XCUBE_PER_MODEL_CREDENTIALS`): a model's
   * admin routes and Cube's API take only a service token naming that model.
   * A service token naming none, and the admin tokens, serve only the routes
   * of no model (credential keys, rewrap, DuckDB).
   */
  perModelCredentials?: boolean;
  /** A kid one model's key set holds is refused in another's (`XCUBE_EXCLUSIVE_KIDS`). */
  exclusiveKids?: boolean;
}

export const DEFAULT_TOKENS: TokenSettings = {
  audience: 'xcube',
  serviceAudience: 'xcube-admin',
  clockToleranceS: 60,
  maxLifetimeS: 3600,
  hs256: 'until-keys',
  serviceKeys: '',
};

function number(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a whole number, not ${JSON.stringify(raw)}`);
  }
  return value;
}

function maxFiles(files: number): number {
  if (files < MAX_FILES_RANGE.min || files > MAX_FILES_RANGE.max) {
    throw new Error(`XCUBE_MAX_SNAPSHOT_FILES must be from ${MAX_FILES_RANGE.min} to ${MAX_FILES_RANGE.max}`);
  }
  return files;
}

/** Every 10 minutes: a report within the hour then means an instance running. */
export const DEFAULT_CONNECTION_HEARTBEAT_MS = 10 * 60 * 1000;

function cubeStoreTimeout(seconds: number): number {
  if (seconds < 1 || seconds > 86400) {
    throw new Error('XCUBE_CUBESTORE_QUERY_TIMEOUT must be from 1 to 86400 seconds, as CUBESTORE_QUERY_TIMEOUT is set on Cube Store');
  }
  return seconds;
}

/** The most SQL runs and exports one instance may hold at once. */
export const MAX_SQL_RUNS_RANGE = { min: 1, max: 1000 };

function maxSqlRuns(runs: number): number {
  if (runs < MAX_SQL_RUNS_RANGE.min || runs > MAX_SQL_RUNS_RANGE.max) {
    throw new Error(`XCUBE_MAX_SQL_RUNS must be from ${MAX_SQL_RUNS_RANGE.min} to ${MAX_SQL_RUNS_RANGE.max}`);
  }
  return runs;
}

function heartbeat(ms: number): number {
  if (ms < 10000 || ms > 30 * 60 * 1000) {
    throw new Error('XCUBE_CONNECTION_HEARTBEAT_MS must be from 10000 to 1800000: well within the hour a report counts for');
  }
  return ms;
}

function credentialSettings(env: NodeJS.ProcessEnv): XcubeSettings['credentials'] {
  const kids = (env.XCUBE_CREDENTIAL_KEY_IDS || '').split(',').map((k) => k.trim()).filter(Boolean);
  if (!kids.length) {
    return undefined;
  }
  const activeKid = env.XCUBE_CREDENTIAL_ACTIVE_KID || (kids.length === 1 ? kids[0] : '');
  if (!activeKid) {
    throw new Error('XCUBE_CREDENTIAL_ACTIVE_KID must name one of XCUBE_CREDENTIAL_KEY_IDS when there are several');
  }
  return { dir: env.XCUBE_CREDENTIAL_KEY_DIR || '/run/secrets/xcube-credential-keys', kids, activeKid };
}

function hs256(raw: string | undefined): 'until-keys' | 'off' {
  const value = (raw || 'until-keys').toLowerCase();
  if (value !== 'until-keys' && value !== 'off') {
    throw new Error(`XCUBE_HS256 is until-keys or off, not ${JSON.stringify(raw)}`);
  }
  return value;
}

function cubeStoreCatalog(raw: string | undefined): 'all' | 'own' {
  const value = (raw || 'all').toLowerCase();
  if (value !== 'all' && value !== 'own') {
    throw new Error(`XCUBE_CUBESTORE_CATALOG is all or own, not ${JSON.stringify(raw)}`);
  }
  return value;
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = (env[name] || 'false').toLowerCase();
  if (value !== 'true' && value !== 'false') {
    throw new Error(`${name} is true or false, not ${JSON.stringify(env[name])}`);
  }
  return value === 'true';
}

function fileTypes(raw: string | undefined): 'yaml' | 'all' {
  const value = (raw || 'yaml').toLowerCase();
  if (value !== 'yaml' && value !== 'all') {
    throw new Error(`XCUBE_FILE_TYPES is yaml or all, not ${JSON.stringify(raw)}`);
  }
  return value;
}

/** The settings, or `null` when `XCUBE_DATABASE_URL` is unset and xcube serves introspection only. */
export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): XcubeSettings | null {
  const databaseUrl = env.XCUBE_DATABASE_URL;
  if (!databaseUrl) {
    return null;
  }

  const adminTokens = (env.XCUBE_ADMIN_TOKENS || '').split(',').map((t) => t.trim()).filter(Boolean);
  for (const token of adminTokens) {
    if (token.length < 32 || !/^[A-Za-z0-9._~-]+$/.test(token)) {
      throw new Error('Each of XCUBE_ADMIN_TOKENS must be at least 32 characters of [A-Za-z0-9._~-]');
    }
    if (token === env.CUBEJS_API_SECRET) {
      throw new Error('XCUBE_ADMIN_TOKENS must not hold CUBEJS_API_SECRET');
    }
  }

  if (flag(env, 'XCUBE_PER_MODEL_CREDENTIALS') && !env.XCUBE_SERVICE_KEYS && !env.XCUBE_SERVICE_KEYS_FILE) {
    // Only a service token naming its model would reach a model's routes, and none could be verified.
    throw new Error('XCUBE_PER_MODEL_CREDENTIALS=true needs the service credential: set XCUBE_SERVICE_KEYS or XCUBE_SERVICE_KEYS_FILE');
  }

  // Checked here, so a value that isn't one fails xcube as it starts, not a DuckDB source's first query.
  duckdbSettingsFromEnv(env);
  exportFetchFromEnv(env);
  exportWritesFromEnv(env);

  return {
    databaseUrl,
    schema: assertSchemaName(env.XCUBE_DATABASE_SCHEMA || 'xcube'),
    migrate: (env.XCUBE_MIGRATE || 'true').toLowerCase() !== 'false',
    pollIntervalMs: number(env, 'XCUBE_POLL_INTERVAL_MS', 60000),
    pollIntervalDownMs: number(env, 'XCUBE_POLL_INTERVAL_DOWN_MS', 10000),
    retireGraceMs: number(env, 'XCUBE_RETIRE_GRACE_MS', 5 * 60 * 1000),
    keepRevisions: Math.max(1, number(env, 'XCUBE_KEEP_REVISIONS', 50)),
    limits: {
      ...DEFAULT_LIMITS,
      maxBytes: number(env, 'XCUBE_MAX_SNAPSHOT_BYTES', DEFAULT_LIMITS.maxBytes),
      maxFiles: maxFiles(number(env, 'XCUBE_MAX_SNAPSHOT_FILES', DEFAULT_LIMITS.maxFiles)),
      fileTypes: fileTypes(env.XCUBE_FILE_TYPES),
    },
    compileQueue: number(env, 'XCUBE_COMPILE_QUEUE', 4),
    compileWaitMs: number(env, 'XCUBE_COMPILE_WAIT_MS', 120000),
    catchUpMs: number(env, 'XCUBE_CATCH_UP_MS', 10000),
    connectionHeartbeatMs: heartbeat(number(env, 'XCUBE_CONNECTION_HEARTBEAT_MS', DEFAULT_CONNECTION_HEARTBEAT_MS)),
    cubeStoreQueryTimeoutMs: cubeStoreTimeout(number(env, 'XCUBE_CUBESTORE_QUERY_TIMEOUT', 120)) * 1000,
    maxSqlRuns: maxSqlRuns(number(env, 'XCUBE_MAX_SQL_RUNS', MAX_RUNS)),
    cubeStoreCatalog: cubeStoreCatalog(env.XCUBE_CUBESTORE_CATALOG),
    adminTokens,
    maxModels: number(env, 'XCUBE_MAX_MODELS', 1000),
    modules: {
      packMin: number(env, 'XCUBE_MODULE_PACK_MIN', 50),
      packMax: Math.max(1, number(env, 'XCUBE_MODULE_PACK_MAX', 300)),
    },
    credentials: credentialSettings(env),
    overlays: {
      ttlS: Math.max(1, number(env, 'XCUBE_OVERLAY_TTL_S', DEFAULT_OVERLAYS.ttlS)),
      maxTtlS: Math.max(1, number(env, 'XCUBE_OVERLAY_MAX_TTL_S', DEFAULT_OVERLAYS.maxTtlS)),
      max: number(env, 'XCUBE_MAX_OVERLAYS', DEFAULT_OVERLAYS.max),
      idleMs: number(env, 'XCUBE_OVERLAY_IDLE_MS', DEFAULT_OVERLAYS.idleMs),
      maxActive: Math.max(1, number(env, 'XCUBE_MAX_ACTIVE_OVERLAYS', DEFAULT_OVERLAYS.maxActive)),
    },
    tokens: {
      audience: env.XCUBE_TOKEN_AUDIENCE || DEFAULT_TOKENS.audience,
      serviceAudience: env.XCUBE_SERVICE_AUDIENCE || DEFAULT_TOKENS.serviceAudience,
      serviceIssuer: env.XCUBE_SERVICE_ISSUER || undefined,
      clockToleranceS: number(env, 'XCUBE_TOKEN_CLOCK_TOLERANCE_S', DEFAULT_TOKENS.clockToleranceS),
      maxLifetimeS: Math.max(1, number(env, 'XCUBE_TOKEN_MAX_LIFETIME_S', DEFAULT_TOKENS.maxLifetimeS)),
      hs256: hs256(env.XCUBE_HS256),
      serviceKeys: env.XCUBE_SERVICE_KEYS || '',
      serviceKeysFile: env.XCUBE_SERVICE_KEYS_FILE || undefined,
      perModelCredentials: flag(env, 'XCUBE_PER_MODEL_CREDENTIALS'),
      exclusiveKids: flag(env, 'XCUBE_EXCLUSIVE_KIDS'),
    },
  };
}
