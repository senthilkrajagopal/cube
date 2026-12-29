import zlib from 'zlib';
import bodyParser from 'body-parser';
import Joi from 'joi';
import type {
  Application as ExpressApplication,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import { getEnv } from '@cubejs-backend/shared';
import { CubejsHandlerError } from '@cubejs-backend/api-gateway';

import { LaneBusyError } from '../runtime/lane';
import {
  OutOfRangeError,
  FolderTreeError,
  KeySetError,
  MAX_MODEL_KEYS,
  OVERLAY_ID,
  type ItemsOutcome,
  type XcubeRuntime,
} from '../runtime/runtime';
import {
  FolderInUseError,
  OlderInstancesError,
  PermissionsError,
  SecurityModeError,
} from '../store/revisions';
import { ConnectionError } from '../connections/connections';
import { duckdbPool } from '../connections/duckdb';
import { isMetaAnswer, writeJson, writeNdjson } from '../json-stream';
import { metaScopeOf, MetaScopeError, type MetaScope } from '../meta-scope';
import { driverAvailability } from '../connections/drivers';
import { DriverUnavailableError } from '../connections/jvm';
import { CredentialError } from '../credentials/credentials';
import { MAX_FILES_RANGE, MODEL_ID, SnapshotError } from '../model/snapshot';
import { checkDataSourceName } from '../names/items';
import { PARAMETER_NAME } from '../sql/classify';
import type { QueueEntry } from '../gateway';
import { SqlRunError, type SqlAnswer, type SqlFailure } from '../sql/runner';
import {
  MAX_ARGUMENTS, MAX_PROCEDURE_NAME, MAX_PROCEDURES, PROCEDURE_ARGUMENT_TYPES,
} from '../sql/procedures';
import {
  EXPORT_MAX_BUFFERED, EXPORT_MAX_TIMEOUT_MS, EXPORT_STALL_MS, EXPORT_TIMEOUT_MS, ExportError, ExportRows, exportFetchFromEnv, LineWriter,
} from '../sql/export';
import {
  MAX_EACH_CALLS, MAX_STEPS, MAX_UPDATES, STEP_HASH,
} from '../sql/linked';
import type { LinkedAnswer } from '../sql/runs';
import { adminAuth } from './auth';
import {
  isTicket, TICKET_TTL_RANGE_S, TICKET_TTL_S, ticketRef, type TicketRoute,
} from '../security/tickets';
import { modelLabel } from '../metrics/cube-events';
import { counter, histogram, type Outcome } from '../metrics/registry';

/** Changeset applies and checks (wechart's X7), made once. */
const changesets = (() => {
  let made: { count: ReturnType<typeof counter>; seconds: ReturnType<typeof histogram> } | null = null;
  return () => {
    made ??= {
      count: counter('xcube_changesets_total', 'Changesets applied or checked, by outcome', ['model', 'mode', 'outcome']),
      seconds: histogram('xcube_changeset_duration_seconds', 'How long a changeset took to apply or check, compiles included', ['model', 'mode', 'outcome']),
    };
    return made;
  };
})();

const file = Joi.object({
  path: Joi.string().required(),
  content: Joi.string().allow('').required(),
});

/** A JSON object of at most `maxBytes` bytes. */
function jsonObject(maxBytes: number) {
  return Joi.object()
    .unknown(true)
    .custom((value, helpers) => (
      Buffer.byteLength(JSON.stringify(value), 'utf8') > maxBytes
        ? helpers.message({ custom: `must be at most ${maxBytes} bytes of JSON` })
        : value
    ));
}

const cancelSchema = Joi.object({
  keys: Joi.array().items(Joi.string().min(1).max(512)).min(1).max(1000)
    .required(),
  processing: Joi.boolean().default(false),
});

const importSchema = Joi.object({
  baseRevision: Joi.number()
    .integer()
    .min(1)
    .allow(null)
    .required(),
  files: Joi.array().items(file).required(),
  source: jsonObject(4096).default({}),
});

const dryRunSchema = Joi.object({
  baseRevision: Joi.number()
    .integer()
    .min(1)
    .allow(null),
  files: Joi.array().items(file).required(),
  source: jsonObject(4096),
  securityContext: jsonObject(16384).default({}),
  probes: Joi.array().max(1000).items(Joi.object({
    id: Joi.string().max(512).required(),
    query: jsonObject(16384).required(),
    compare: Joi.boolean().default(false),
  })).default([]),
});

/** A group name as the client's identity provider sends it. */
const group = Joi.string().min(1).max(256);

const folderSchema = Joi.object({
  id: Joi.string().max(64).required(),
  parentId: Joi.string().max(64).allow(null).required(),
  allowedGroups: Joi.array().max(10000).items(group),
});

const itemSchema = Joi.object({
  folderId: Joi.string().max(64).required(),
  name: Joi.string().max(64).required(),
  kind: Joi.string().valid('cube', 'view').required(),
  yaml: Joi.string().allow('').required(),
});

const itemRefSchema = Joi.object({
  folderId: Joi.string().max(64).required(),
  name: Joi.string().max(64).required(),
});

const foldersSchema = Joi.object({
  folders: Joi.array().max(100000).items(folderSchema).required(),
  security: Joi.boolean(),
});

const keysSchema = Joi.object({
  version: Joi.number()
    .integer()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .required(),
  issuer: Joi.string().min(1).max(256).allow(null),
  keys: Joi.array()
    .min(1)
    .max(MAX_MODEL_KEYS)
    .items(Joi.object().unknown(true))
    .required(),
});

const itemsSnapshotSchema = Joi.object({
  baseRevision: Joi.number()
    .integer()
    .min(1)
    .allow(null)
    .required(),
  folders: Joi.array().max(100000).items(folderSchema).required(),
  // The model's own cap is XCUBE_MAX_SNAPSHOT_FILES.
  items: Joi.array().max(MAX_FILES_RANGE.max).items(itemSchema).required(),
  source: jsonObject(4096).default({}),
});

const changesetSchema = Joi.object({
  baseRevision: Joi.number()
    .integer()
    .min(1)
    .allow(null)
    .required(),
  upserts: Joi.array().max(20000).items(itemSchema).default([]),
  deletes: Joi.array().max(20000).items(itemRefSchema).default([]),
  source: jsonObject(4096).default({}),
});

const changesetCheckSchema = changesetSchema.keys({
  baseRevision: Joi.number()
    .integer()
    .min(1)
    .allow(null),
  securityContext: jsonObject(16384).default({}),
  probes: Joi.array().max(1000).items(Joi.object({
    id: Joi.string().max(512).required(),
    query: jsonObject(16384).required(),
    compare: Joi.boolean().default(false),
  })).default([]),
});

const resolveSchema = Joi.object({
  folderId: Joi.string().max(64).required(),
  names: Joi.array().max(1000).items(Joi.string().max(64)).required(),
  overlay: Joi.string().pattern(OVERLAY_ID),
});

const connectionTestSchema = Joi.object({
  driver: Joi.string().max(64).required(),
  authMethod: Joi.string().max(64).required(),
  fields: Joi.object().unknown(true).default({}),
  sealed: Joi.object().unknown(true).default({}),
});

const connectionSchema = connectionTestSchema.keys({
  folderId: Joi.string().max(64).required(),
  // The procedures a run may call on it, by their exact names (checked by `checkProcedureList`).
  procedures: Joi.array().max(MAX_PROCEDURES).items(Joi.string().max(MAX_PROCEDURE_NAME)).default([]),
  // Whether a linked run may change the database through it, and the step texts it may run, by their SHA-256 (`sql/linked.ts`).
  allowUpdates: Joi.boolean().default(false),
  updates: Joi.array().max(MAX_UPDATES).items(Joi.string().pattern(STEP_HASH)).default([]),
  revisions: Joi.object().pattern(Joi.string(), Joi.string().max(128)).default({}),
  // null: create it, never over another; a version: edit or move that version of it (R71 2.5).
  baseVersion: Joi.number().integer().min(1).allow(null)
    .required(),
});

const rewrapSchema = Joi.object({
  items: Joi.array().min(1).max(1000).items(Joi.object({
    ref: Joi.string().max(256).required(),
    driver: Joi.string().max(64).required(),
    field: Joi.string().max(64).required(),
    fields: Joi.object().unknown(true).required(),
    envelope: Joi.object().unknown(true).required(),
  }))
    .required(),
});

/** A SQL run's id: wechart's, a UUID. */
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The most items a list parameter may hold, of any dialect: each dialect's own is less or equal (`MAX_BOUND`). */
const MAX_LIST = 65535;

/** A SQL run: the statement, and its caps (R50's by default), within xcube's own ceilings. */
const sqlSchema = Joi.object({
  sql: Joi.string().min(1).max(100000).required(),
  runId: Joi.string().pattern(RUN_ID).required(),
  maxRows: Joi.number().integer().min(1).max(100000)
    .default(10000),
  timeoutMs: Joi.number().integer().min(1000).max(600000)
    .default(30000),
  maxBytes: Joi.number().integer().min(1024).max(100 * 1024 * 1024)
    .default(10 * 1024 * 1024),
  // BigQuery only: its job fails, without charge, past this many bytes billed. Athena refuses it (its workgroup caps).
  maxBytesBilled: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER),
  // `{{name}}`'s values, bound, never written into the SQL; each checked against its type when the run binds it.
  // A list (`IN ({{name}})`) is an array; empty is refused when bound (`empty_list`), with its own reason.
  parameters: Joi.object().pattern(
    Joi.string().pattern(PARAMETER_NAME).max(64),
    Joi.object({
      type: Joi.string().valid('text', 'number', 'date', 'datetime', 'boolean').required(),
      value: Joi.alternatives(
        Joi.string().max(100000),
        Joi.boolean(),
        Joi.array().items(Joi.alternatives(Joi.string().max(100000), Joi.boolean())).max(MAX_LIST),
      ).required(),
    }),
  ).max(100),
});

/**
 * An export: a table (`table`, with `schema`, `columns`, and on TDV a
 * published `catalog`), or a caller's SELECT (`sql`, with `parameters`,
 * whose values may be lists), never both.
 */
const exportSchema = Joi.object({
  runId: Joi.string().pattern(RUN_ID).required(),
  catalog: Joi.string().min(1).max(256),
  schema: Joi.string().min(1).max(256),
  table: Joi.string().min(1).max(256),
  columns: Joi.array().items(Joi.string().min(1).max(256)).min(1).max(4096),
  sql: Joi.string().min(1).max(100000),
  parameters: Joi.object().pattern(
    Joi.string().pattern(PARAMETER_NAME).max(64),
    Joi.object({
      type: Joi.string().valid('text', 'number', 'date', 'datetime', 'boolean').required(),
      value: Joi.alternatives(
        Joi.string().max(100000),
        Joi.boolean(),
        // Empty is refused when bound (`empty_list`), with its own reason.
        Joi.array().items(Joi.alternatives(Joi.string().max(100000), Joi.boolean())).max(MAX_LIST),
      ).required(),
    }),
  ).max(100),
  timeoutMs: Joi.number().integer().min(1000).max(EXPORT_MAX_TIMEOUT_MS)
    .default(EXPORT_TIMEOUT_MS),
}).xor('table', 'sql')
  .without('sql', ['catalog', 'schema', 'columns'])
  .without('table', ['parameters']);

const procedureSchema = Joi.object({
  runId: Joi.string().pattern(RUN_ID).required(),
  procedure: Joi.string().min(1).max(MAX_PROCEDURE_NAME).required(),
  arguments: Joi.array().max(MAX_ARGUMENTS).items(Joi.object({
    name: Joi.string().min(1).max(128).required(),
    type: Joi.string().valid(...PROCEDURE_ARGUMENT_TYPES).required(),
    value: Joi.alternatives(Joi.string().max(10 * 1024 * 1024), Joi.boolean()).allow(null).required(),
  })).default([]),
  timeoutMs: Joi.number().integer().min(1000).max(EXPORT_MAX_TIMEOUT_MS)
    .default(EXPORT_TIMEOUT_MS),
});

/** A procedure's argument in a linked run's step: a list where the step's `each` names it. */
const stepArgumentSchema = Joi.object({
  name: Joi.string().min(1).max(128).required(),
  type: Joi.string().valid(...PROCEDURE_ARGUMENT_TYPES).required(),
  value: Joi.alternatives(
    Joi.string().max(10 * 1024 * 1024),
    Joi.boolean(),
    Joi.array().max(MAX_EACH_CALLS).items(Joi.alternatives(Joi.string().max(10 * 1024 * 1024), Joi.boolean()).allow(null)),
  ).allow(null).required(),
});

/** A linked run's step: SQL sent whole, its `{{name}}` bound; or a procedure's call, once or per value of what `each` names. */
const linkedStepSchema = Joi.object({
  sql: Joi.string().min(1).max(100000),
  parameters: exportSchema.extract('parameters'),
  procedure: Joi.string().min(1).max(MAX_PROCEDURE_NAME),
  // No default: a SQL step names none.
  arguments: Joi.array().max(MAX_ARGUMENTS).items(stepArgumentSchema),
  each: Joi.array().max(MAX_ARGUMENTS).items(Joi.string().min(1).max(128)),
}).xor('sql', 'procedure')
  .without('sql', ['each'])
  .without('procedure', ['parameters']);

/** An export ticket's mint: what it may run (an export's body, or a procedure's), and for how long. */
const ticketMintSchema = Joi.object({
  route: Joi.string().valid('export', 'procedure').required(),
  request: Joi.object().required(),
  ttlSeconds: Joi.number().integer().min(TICKET_TTL_RANGE_S.min).max(TICKET_TTL_RANGE_S.max)
    .default(TICKET_TTL_S),
});

/** What a streamed route names in its log, and whether a failure answers its statement. */
type DescribeRows = (body: any) => { source: string; statement: boolean };

/** Runs a streamed route's rows into `rows`. */
type ExecuteRows = (model: string, name: string, body: any, rows: ExportRows) => Promise<SqlAnswer & Partial<Pick<LinkedAnswer, 'steps'>>>;

/** A linked run (`sql/linked.ts`): its steps before and after the read, the read as an export's or a procedure's, its time cap. */
const linkedRunSchema = Joi.object({
  runId: Joi.string().pattern(RUN_ID).required(),
  before: Joi.array().max(MAX_STEPS).items(linkedStepSchema).default([]),
  read: Joi.object({
    catalog: exportSchema.extract('catalog'),
    schema: exportSchema.extract('schema'),
    table: exportSchema.extract('table'),
    columns: exportSchema.extract('columns'),
    sql: exportSchema.extract('sql'),
    parameters: exportSchema.extract('parameters'),
    procedure: procedureSchema.extract('procedure').optional(),
    // No default: a statement or a table names none.
    arguments: Joi.array().max(MAX_ARGUMENTS).items(Joi.object({
      name: Joi.string().min(1).max(128).required(),
      type: Joi.string().valid(...PROCEDURE_ARGUMENT_TYPES).required(),
      value: Joi.alternatives(Joi.string().max(10 * 1024 * 1024), Joi.boolean()).allow(null).required(),
    })),
  }).xor('table', 'sql', 'procedure')
    .without('sql', ['catalog', 'schema', 'columns', 'arguments'])
    .without('table', ['parameters', 'arguments'])
    .without('procedure', ['catalog', 'schema', 'columns', 'parameters'])
    .required(),
  after: Joi.array().max(MAX_STEPS).items(linkedStepSchema).default([]),
  timeoutMs: Joi.number().integer().min(1000).max(EXPORT_MAX_TIMEOUT_MS)
    .default(EXPORT_TIMEOUT_MS),
});

const describeSchema = Joi.object({
  runId: Joi.string().pattern(RUN_ID).required(),
  sql: Joi.string().min(1).max(100000).required(),
  parameters: exportSchema.extract('parameters'),
  timeoutMs: Joi.number().integer().min(1000).max(10 * 60 * 1000)
    .default(30000),
});

const sqlCancelSchema = Joi.object({
  runId: Joi.string().pattern(RUN_ID).required(),
});

/** What a SQL-run route answers: a run's answer, or a describe's columns and method. */
type RunAnswer = Pick<SqlAnswer, 'statement' | 'durationMs' | 'redactedSql'> & Partial<SqlAnswer> & { method?: 'describe' | 'wrap' };

/** How each way a SQL run fails is answered. */
const SQL_STATUS: Record<SqlFailure, number> = {
  not_read_only: 400,
  several_statements: 400,
  invalid_parameters: 400,
  parameters_unsupported: 400,
  cap_unsupported: 400,
  not_select: 400,
  unknown_connection: 404,
  unknown_overlay: 404,
  run_in_progress: 409,
  timeout: 422,
  cancelled: 422,
  query_failed: 422,
  connect_failed: 502,
  busy: 503,
  driver_unavailable: 503,
  procedure_not_allowed: 403,
  unknown_procedure: 404,
  procedure_unsupported: 400,
  invalid_arguments: 400,
  describe_unsupported: 422,
  linked_run_unsupported: 400,
  updates_off: 403,
  update_not_allowed: 403,
  client_too_slow: 422,
  outside_model: 403,
};

const overlaySchema = Joi.object({
  upserts: Joi.array().max(2000).items(itemSchema).default([]),
  deletes: Joi.array().max(2000).items(itemRefSchema).default([]),
  // The workspace's data sources, as they would land: short names in their folders.
  connections: Joi.array().max(20).items(connectionTestSchema.keys({
    folderId: Joi.string().max(64).required(),
    name: Joi.string().max(64).required(),
  })).default([]),
  ttlSeconds: Joi.number().integer().min(1),
  baseVersion: Joi.number().integer().min(1).allow(null),
});

class AdminError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function valid<T>(schema: Joi.ObjectSchema, input: unknown): T {
  const { error, value } = schema.validate(input ?? {}, { abortEarly: true });
  if (error) {
    throw new AdminError(400, 'bad_request', `Invalid request: ${error.message}`);
  }
  return value;
}

function modelOf(req: Request): string {
  const { model } = req.params;
  if (!MODEL_ID.test(model)) {
    throw new AdminError(400, 'invalid_model_id', 'A model id is 1 to 63 of a-z, 0-9, _ and -, starting with a letter or digit');
  }
  return model;
}

/** Answers an items import or changeset as the snapshot import answers. */
function answerItems(res: Response, model: string, outcome: ItemsOutcome, what: 'snapshot' | 'changeset') {
  switch (outcome.status) {
    case 'mode':
      throw new AdminError(409, 'mode', `Model "${model}" holds a file set; send an items snapshot first`);
    case 'conflict':
      throw new AdminError(409, 'conflict', `The model changed since the ${what}'s base revision`, {
        currentRevision: outcome.current?.revision ?? null,
        currentItemsHash: outcome.current?.itemsHash ?? null,
      });
    case 'invalid':
      throw new AdminError(422, 'invalid_items', `The ${what} can't be published`, {
        errors: outcome.errors,
        cubeMessage: outcome.cubeMessage,
      });
    default: {
      const { head } = outcome;
      res.status(outcome.status === 'created' ? 201 : 200).json({
        model,
        generation: head.generation,
        revision: head.revision,
        created: outcome.status === 'created',
        contentHash: head.contentHash,
        itemsHash: head.itemsHash ?? null,
        items: outcome.items,
      });
    }
  }
}

type Handler = (req: Request, res: Response) => Promise<void>;

/**
 * xcube's admin routes, for wechart's server alone:
 *
 * - `PUT {basePath}/v1/semantic/models/:model/snapshot` imports the whole
 *   model as its new current revision; with `?dryRun=true` it only checks it
 *   and runs its probes, and stores nothing.
 * - `GET {basePath}/v1/semantic/models/:model/revision` is the model's
 *   current revision.
 *
 * They have their own authentication; Cube's `checkAuth` and API scopes
 * don't apply.
 */
export interface AdminReads {
  /**
   * A model's field list, unfiltered, merged across modules (`extended`: as
   * `/v1/meta?extended`); with `revision`, from that revision or a newer.
   */
  meta(model: string, extended: boolean, options?: { revision?: number; res?: any; hidden?: boolean }): Promise<{ status: number; body: any }>;
  /** A model's pre-aggregation partitions and their build state, as Cube's system route answers. */
  partitions(model: string, query: any): Promise<{ status: number; body: any }>;
  /** A model's pre-aggregation build queue, in its served epoch. */
  queue(model: string): Promise<QueueEntry[]>;
  /** Cancels entries of a model's build queue by key; processing ones only with `processing`. */
  cancel(model: string, keys: string[], processing: boolean): Promise<{ cancelled: any[]; notCancelled: any[] }>;
}

export function initAdminRoutes(
  app: ExpressApplication,
  basePath: string,
  runtime: XcubeRuntime,
  logger: (message: string, params?: Record<string, unknown>) => void,
  reads?: AdminReads,
) {
  const { adminTokens } = runtime.settings;
  const { serviceKeys, serviceKeysFile } = runtime.tokens;
  if (!adminTokens.length && !serviceKeys && !serviceKeysFile) {
    logger('xcube: admin routes are off, as neither XCUBE_SERVICE_KEYS nor XCUBE_ADMIN_TOKENS is set', {});
    return;
  }

  const auth = adminAuth(adminTokens, runtime.verifier);
  const json = bodyParser.json({ limit: getEnv('maxRequestSize') });
  const base = `${basePath}/v1/semantic/models/:model`;

  const handle = (name: string, handler: Handler): RequestHandler => (req: Request, res: Response, _next: NextFunction) => {
    const started = Date.now();
    handler(req, res).catch((e: any) => {
      let status = 500;
      let body: Record<string, unknown>;
      if (e instanceof AdminError) {
        status = e.status;
        body = { error: e.message, code: e.code, ...e.details };
      } else if (e instanceof SnapshotError) {
        status = e.status;
        body = { error: e.message, code: e.code };
      } else if (e instanceof FolderTreeError) {
        status = 400;
        body = { error: 'The folder tree can\'t be taken as it is', code: 'invalid_folders', problems: e.problems };
      } else if (e instanceof KeySetError) {
        status = 400;
        body = { error: e.message, code: e.code };
      } else if (e instanceof ConnectionError) {
        status = e.code === 'invalid_connection' || e.code === 'default_outside_root' ? 400 : 409;
        body = { error: e.message, code: e.code, problems: e.problems, ...e.details };
      } else if (e instanceof CredentialError) {
        status = 422;
        body = { error: e.message, code: 'invalid_secret' };
      } else if (e instanceof PermissionsError) {
        status = 400;
        body = { error: e.message, code: 'invalid_permissions', problems: e.problems };
      } else if (e instanceof OlderInstancesError) {
        status = 409;
        body = { error: e.message, code: 'older_instances', instances: e.instances };
      } else if (e instanceof SecurityModeError) {
        status = 409;
        body = { error: e.message, code: 'mode' };
      } else if (e instanceof FolderInUseError) {
        status = 409;
        body = { error: e.message, code: 'folder_in_use', folders: e.folders };
      } else if (e instanceof OutOfRangeError) {
        status = 409;
        body = { error: e.message, code: 'reference_range', items: e.items };
      } else if (e instanceof DriverUnavailableError) {
        status = 503;
        body = { error: e.message, code: 'driver_unavailable', type: e.type };
      } else if (e instanceof LaneBusyError) {
        status = 503;
        res.set('Retry-After', String(Math.ceil(e.retryAfterMs / 1000)));
        body = { error: e.message, code: 'busy', retryAfterMs: e.retryAfterMs };
      } else if (e instanceof CubejsHandlerError) {
        status = e.status;
        body = { error: e.message, code: status === 503 ? 'unavailable' : 'error' };
      } else if (e?.code && /^(08|57P|53)/.test(String(e.code)) || /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|Connection terminated/.test(String(e?.message))) {
        status = 503;
        body = { error: 'xcube\'s database is not reachable', code: 'unavailable' };
      } else {
        body = { error: 'Internal error', code: 'internal' };
      }
      logger('xcube: admin request failed', {
        route: name, model: req.params.model, status, error: String(e?.message ?? e), durationMs: Date.now() - started,
      });
      if (!res.headersSent) {
        res.status(status).json(body);
      }
    });
  };

  // A model xcube holds, or 404.
  const requireModel = async (model: string) => {
    const status = await runtime.status(model);
    if (!status) {
      throw new AdminError(404, 'unknown_model', `Unknown model "${model}"`);
    }
    return status;
  };

  app.get(`${base}/revision`, auth, handle('revision', async (req, res) => {
    const model = modelOf(req);
    const status = await runtime.status(model);
    if (!status) {
      throw new AdminError(404, 'unknown_model', `Unknown model "${model}"`);
    }
    res.json(status);
  }));

  app.put(`${base}/snapshot`, auth, json, handle('snapshot', async (req, res) => {
    const model = modelOf(req);
    const started = Date.now();

    if (req.body && Array.isArray(req.body.items)) {
      if (req.query.dryRun !== undefined) {
        throw new AdminError(400, 'bad_request', 'An items snapshot has no dry run; check a changeset instead');
      }
      const body = valid<any>(itemsSnapshotSchema, req.body);
      const outcome = await runtime.importItemsSnapshot(model, body);
      logger('xcube: imported an items snapshot', {
        model, items: body.items.length, folders: body.folders.length, status: outcome.status, durationMs: Date.now() - started,
      });
      answerItems(res, model, outcome, 'snapshot');
      return;
    }

    if (req.query.dryRun === 'true') {
      const body = valid<any>(dryRunSchema, req.body);
      const result = await runtime.dryRun(model, body.files, body.securityContext, body.probes);
      logger('xcube: checked a snapshot', {
        model,
        files: body.files.length,
        probes: body.probes.length,
        valid: result.valid,
        contentHash: result.contentHash.slice(0, 12),
        durationMs: Date.now() - started,
      });
      res.json(result);
      return;
    }
    if (req.query.dryRun !== undefined && req.query.dryRun !== 'false') {
      throw new AdminError(400, 'bad_request', 'dryRun is true or false');
    }

    const body = valid<any>(importSchema, req.body);
    const outcome = await runtime.importSnapshot(model, body.baseRevision, body.files, body.source);
    const logged = { model, files: body.files.length, durationMs: Date.now() - started };

    switch (outcome.status) {
      case 'mode':
        throw new AdminError(409, 'mode', `Model "${model}" holds items; send changesets or an items snapshot`);
      case 'conflict':
        logger('xcube: refused a snapshot on a stale base', { ...logged, baseRevision: body.baseRevision });
        throw new AdminError(409, 'conflict', 'The model changed since the snapshot\'s base revision', {
          currentRevision: outcome.current?.revision ?? null,
          currentContentHash: outcome.current?.contentHash ?? null,
        });
      case 'invalid':
        logger('xcube: refused a snapshot that does not compile', { ...logged, errors: outcome.validation.errors.length });
        throw new AdminError(422, 'invalid_snapshot', 'The model does not compile', {
          contentHash: outcome.contentHash,
          errors: outcome.validation.errors,
          cubeMessage: outcome.validation.cubeMessage,
        });
      default: {
        const { head } = outcome;
        logger('xcube: imported a snapshot', {
          ...logged,
          revision: head.revision,
          created: outcome.status === 'created',
          contentHash: head.contentHash.slice(0, 12),
        });
        res.status(outcome.status === 'created' ? 201 : 200).json({
          model,
          generation: head.generation,
          revision: head.revision,
          created: outcome.status === 'created',
          contentHash: head.contentHash,
        });
      }
    }
  }));

  app.get(`${base}/folders`, auth, handle('folders', async (req, res) => {
    const model = modelOf(req);
    const tree = await runtime.folderTree(model);
    if (!tree) {
      throw new AdminError(404, 'unknown_model', `Unknown model "${model}"`);
    }
    res.json(tree);
  }));

  app.put(`${base}/folders`, auth, json, handle('folders', async (req, res) => {
    const model = modelOf(req);
    const body = valid<any>(foldersSchema, req.body);
    const result = await runtime.putFolders(model, body.folders, body.security);
    logger('xcube: replaced the folder tree', {
      model,
      folders: body.folders.length,
      withGroups: body.folders.filter((f: any) => f.allowedGroups !== undefined).length,
      security: result.security,
      permissionsVersion: result.permissionsVersion,
    });
    res.json({ model, ...result });
  }));

  app.put(`${base}/keys`, auth, json, handle('keys', async (req, res) => {
    const model = modelOf(req);
    const body = valid<any>(keysSchema, req.body);
    const result = await runtime.putKeys(model, body);
    if (result.outcome === 'kid_in_use') {
      logger('xcube: key set pushed', { model, version: body.version, outcome: result.outcome, kids: result.kids });
      // Which kids, never which models hold them.
      throw new AdminError(
        409,
        'kid_in_use',
        `Another model's key set holds ${result.kids.map((k) => `"${k}"`).join(', ')}, and this deployment gives each model kids of its own (XCUBE_EXCLUSIVE_KIDS)`,
        { model, kids: result.kids, version: result.current?.version ?? null },
      );
    }
    const { current } = result;
    const answer = {
      model, version: current.version, issuer: current.issuer, kids: current.keys.map((k) => k.kid),
    };
    logger('xcube: key set pushed', { model, version: body.version, outcome: result.outcome, kids: answer.kids });
    switch (result.outcome) {
      case 'stale':
        throw new AdminError(409, 'stale_keys', `Model "${model}" already has key set version ${current.version}; a set must have a higher version`, answer);
      case 'conflict':
        throw new AdminError(409, 'conflict', `Key set version ${current.version} of model "${model}" holds other keys`, answer);
      default:
        res.json({ ...answer, applied: result.outcome === 'replaced' });
    }
  }));

  app.get(`${base}/keys`, auth, handle('keys', async (req, res) => {
    const model = modelOf(req);
    const set = await runtime.keysOf(model);
    if (!set) {
      throw new AdminError(404, 'no_keys', `Model "${model}" has no keys; it takes HS256 tokens while XCUBE_HS256 allows them`);
    }
    res.json({ model, ...set });
  }));

  app.post(`${base}/pre-aggregations/partitions`, auth, json, handle('partitions', async (req, res) => {
    const model = modelOf(req);
    if (!reads) {
      throw new AdminError(404, 'not_found', 'Not served here');
    }
    const { status, body } = await reads.partitions(model, req.body?.query ?? {});
    res.status(status).json(body);
  }));

  app.get(`${base}/meta`, auth, handle('meta', async (req, res) => {
    const model = modelOf(req);
    if (!reads) {
      throw new AdminError(404, 'not_found', 'Not served here');
    }
    if (req.query.extended !== undefined && req.query.extended !== 'true' && req.query.extended !== 'false') {
      throw new AdminError(400, 'bad_request', 'extended is true or false');
    }
    if (req.query.hidden !== undefined && req.query.hidden !== 'true' && req.query.hidden !== 'false') {
      throw new AdminError(400, 'bad_request', 'hidden is true or false');
    }
    const least = req.query.revision;
    if (least !== undefined && (typeof least !== 'string' || !/^[1-9]\d{0,9}$/.test(least))) {
      throw new AdminError(400, 'bad_request', 'revision is a revision number');
    }
    // `/v1/meta`'s scope: only some cubes, without members, as NDJSON (`extended` stays this route's).
    let scope: MetaScope;
    try {
      scope = metaScopeOf('GET', req.query as Record<string, unknown>, undefined, req.get('accept'));
    } catch (e: any) {
      if (e instanceof MetaScopeError) {
        throw new AdminError(400, 'bad_request', e.message);
      }
      throw e;
    }
    const scoped = scope.cubes !== undefined || !scope.members;
    const { status, body } = await reads.meta(model, req.query.extended === 'true', {
      revision: least === undefined ? undefined : Number(least),
      res,
      hidden: req.query.hidden === 'true',
      ...(scoped ? { scope } : {}),
    });
    if (status < 300 && isMetaAnswer(body)) {
      // A cube at a time: a big model's meta outgrows one string.
      await (scope.format === 'ndjson' ? writeNdjson(res, body) : writeJson(res, body, status));
      return;
    }
    res.status(status).json(body);
  }));

  app.get(`${base}/pre-aggregations/queue`, auth, handle('queue', async (req, res) => {
    const model = modelOf(req);
    if (!reads) {
      throw new AdminError(404, 'not_found', 'Not served here');
    }
    await requireModel(model);
    res.json({ model, queue: await reads.queue(model) });
  }));

  app.post(`${base}/pre-aggregations/queue/cancel`, auth, json, handle('queue-cancel', async (req, res) => {
    const model = modelOf(req);
    if (!reads) {
      throw new AdminError(404, 'not_found', 'Not served here');
    }
    const body = valid<{ keys: string[]; processing?: boolean }>(cancelSchema, req.body);
    await requireModel(model);
    const result = await reads.cancel(model, body.keys, body.processing === true);
    logger('xcube: queued builds cancelled', {
      model, cancelled: result.cancelled.length, notCancelled: result.notCancelled.length,
    });
    res.json({ model, ...result });
  }));

  app.get(`${base}/refresh-worker`, auth, handle('refresh-worker', async (req, res) => {
    const model = modelOf(req);
    const status = await requireModel(model);
    const workers = await runtime.refreshWorkers(model);
    res.json({ model, revision: status.current?.revision ?? null, rollupOnly: status.rollupOnly, workers });
  }));

  app.post(`${base}/changesets`, auth, json, handle('changesets', async (req, res) => {
    const model = modelOf(req);
    const started = Date.now();
    // Counted once per request, as an apply or a check: `applyChangeset` calls itself to retry.
    const mode = req.query.dryRun === 'true' ? 'check' : 'apply';
    let outcome: Outcome = 'error';
    const counted = () => {
      // A request refused before an outcome was known (its body, its base revision): refused, not failed.
      if (outcome === 'error' && res.statusCode >= 400 && res.statusCode < 500) {
        outcome = 'refused';
      }
      const labels = { model: modelLabel(model, runtime.followedModels()), mode, outcome };
      changesets().count.inc(labels);
      changesets().seconds.observe(labels, (Date.now() - started) / 1000);
    };
    res.once('finish', counted);
    if (req.query.dryRun === 'true') {
      const body = valid<any>(changesetCheckSchema, req.body);
      const result = await runtime.applyChangeset(model, { ...body, baseRevision: body.baseRevision ?? null }, {
        securityContext: body.securityContext,
        probes: body.probes,
      });
      if ('status' in result) {
        outcome = result.status === 'created' || result.status === 'unchanged' ? 'ok' : 'refused';
        answerItems(res, model, result, 'changeset');
        return;
      }
      outcome = result.valid ? 'ok' : 'refused';
      logger('xcube: checked a changeset', {
        model, upserts: body.upserts.length, deletes: body.deletes.length, valid: result.valid, durationMs: Date.now() - started,
      });
      res.json(result);
      return;
    }
    if (req.query.dryRun !== undefined && req.query.dryRun !== 'false') {
      throw new AdminError(400, 'bad_request', 'dryRun is true or false');
    }
    const body = valid<any>(changesetSchema, req.body);
    const applied = await runtime.applyChangeset(model, body) as ItemsOutcome;
    outcome = applied.status === 'created' || applied.status === 'unchanged' ? 'ok' : 'refused';
    logger('xcube: applied a changeset', {
      model, upserts: body.upserts.length, deletes: body.deletes.length, status: applied.status, durationMs: Date.now() - started,
    });
    answerItems(res, model, applied, 'changeset');
  }));

  app.get(`${base}/items`, auth, handle('items', async (req, res) => {
    const model = modelOf(req);
    const items = await runtime.itemsOf(model);
    if (!items) {
      throw new AdminError(404, 'unknown_model', `Unknown model "${model}"`);
    }
    res.json(items);
  }));

  app.post(`${base}/resolve`, auth, json, handle('resolve', async (req, res) => {
    const model = modelOf(req);
    const body = valid<any>(resolveSchema, req.body);
    res.json(await runtime.resolveNames(model, body.folderId, body.names, body.overlay));
  }));

  // Not per model: the keys the client seals data-source secrets to, and their rotation.
  app.get(`${basePath}/v1/semantic/credential-keys`, auth, handle('credential-keys', async (_req, res) => {
    res.json({ keys: runtime.credentialKeys?.publicKeys() ?? [] });
  }));

  app.post(`${basePath}/v1/semantic/credentials/rewrap`, auth, json, handle('rewrap', async (req, res) => {
    const body = valid<any>(rewrapSchema, req.body);
    const items = runtime.rewrap(body.items);
    logger('xcube: secrets re-wrapped', { items: items.length, failed: items.filter((i: any) => i.error).length });
    res.json({ items });
  }));

  // Not per model: the pod's DuckDB instances, open (closing ones too) against their cap, in use, and waited for.
  app.get(`${basePath}/v1/semantic/duckdb`, auth, handle('duckdb', async (_req, res) => {
    res.json(duckdbPool().stats());
  }));

  const connectionNameOf = (req: Request) => {
    const problem = checkDataSourceName(req.params.name);
    if (problem) {
      throw new AdminError(400, 'invalid_connection_name', problem);
    }
    return req.params.name;
  };

  // The driver types a connection may use, each available or not here: the same for every model.
  app.get(`${base}/drivers`, auth, handle('drivers', async (req, res) => {
    modelOf(req);
    res.json({ drivers: driverAvailability() });
  }));

  app.get(`${base}/connections`, auth, handle('connections', async (req, res) => {
    const model = modelOf(req);
    res.json({ model, connections: await runtime.listConnections(model) });
  }));

  app.post(`${base}/connections/test`, auth, json, handle('connections', async (req, res) => {
    const model = modelOf(req);
    const body = valid<any>(connectionTestSchema, req.body);
    const started = Date.now();
    const result = await runtime.testConnection(body);
    logger('xcube: connection tested', { model, driver: body.driver, ok: result.ok, durationMs: Date.now() - started });
    res.json(result);
  }));

  app.put(`${base}/connections/:name`, auth, json, handle('connections', async (req, res) => {
    const model = modelOf(req);
    const name = connectionNameOf(req);
    const body = valid<any>(connectionSchema, req.body);
    const stored = await runtime.putConnection(model, name, body);
    logger('xcube: connection stored', { model, connection: name, driver: stored.driver, version: stored.version });
    res.json({ model, ...stored });
  }));

  app.get(`${base}/connections/:name/health`, auth, handle('connections', async (req, res) => {
    const model = modelOf(req);
    const health = await runtime.connectionHealth(model, connectionNameOf(req));
    if (!health) {
      throw new AdminError(404, 'unknown_connection', 'No such connection');
    }
    res.json({ model, ...health });
  }));

  app.delete(`${base}/connections/:name`, auth, handle('connections', async (req, res) => {
    const model = modelOf(req);
    const name = connectionNameOf(req);
    const dropped = await runtime.deleteConnection(model, name);
    logger('xcube: connection dropped', { model, connection: name, existed: dropped });
    res.status(204).end();
  }));

  const overlayIdOf = (req: Request) => {
    if (!OVERLAY_ID.test(req.params.id)) {
      throw new AdminError(400, 'invalid_overlay_id', 'An overlay id is 1 to 64 of A-Z, a-z, 0-9, _ and -');
    }
    return req.params.id;
  };

  /**
   * Runs read-only SQL (`sql/runs.ts`). The answer is the rows, or the
   * failure with its code; neither the SQL nor the database's message is
   * logged, only what ran where and how it ended.
   */
  const runSql = (
    route: string,
    targetOf: (req: Request) => { connection: string; overlay?: string } | { cubeStore: true },
    schema: Joi.ObjectSchema = sqlSchema,
    execute: (model: string, target: { connection: string; overlay?: string } | { cubeStore: true }, body: any) => Promise<RunAnswer>
      = (model, target, body) => runtime.runSql(model, target, body),
  ) => handle(route, async (req, res) => {
    const model = modelOf(req);
    const body = valid<any>(schema, req.body);
    const target = targetOf(req);
    await requireModel(model);
    const started = Date.now();
    const logged = {
      model,
      target: 'cubeStore' in target ? 'cubestore' : `${target.overlay === undefined ? '' : `overlay ${target.overlay}/`}${target.connection}`,
      runId: body.runId,
    };
    try {
      const answer = await execute(model, target, body);
      logger('xcube: SQL run', {
        ...logged, outcome: 'ok', statement: answer.statement, rows: answer.rowCount, truncated: answer.truncated, durationMs: answer.durationMs,
      });
      res.json(answer);
    } catch (e) {
      if (!(e instanceof SqlRunError)) {
        throw e;
      }
      logger('xcube: SQL run', {
        ...logged, outcome: e.code, ...(e.partial ? { rows: e.partial.rowCount } : {}), durationMs: Date.now() - started,
      });
      const status = SQL_STATUS[e.code];
      if (status === 503 && e.code !== 'driver_unavailable') {
        res.set('Retry-After', '5');
      }
      res.status(status).json({
        error: e.message,
        code: e.code,
        ...(e.reason ? { reason: e.reason } : {}),
        ...(e.refused ? { refused: e.refused } : {}),
        statement: e.statement,
        redactedSql: e.redactedSql,
        ...(e.durationMs === null ? {} : { durationMs: e.durationMs }),
        // A stopped run: the rows read before the stop.
        ...(e.partial ?? {}),
        // Cube Store runs a stopped query on: until when at the latest, `null` when nothing bounds it (see …/sql/runs/{runId}).
        ...(e.runsOn ? { stillRunning: true, endsBy: e.runsOn.endsBy?.toISOString() ?? null } : {}),
      });
    }
  });

  app.post(`${base}/connections/:name/sql`, auth, json, runSql('sql', (req) => {
    const name = connectionNameOf(req);
    const { overlay } = req.query;
    if (overlay === undefined) {
      return { connection: name };
    }
    if (typeof overlay !== 'string' || !OVERLAY_ID.test(overlay)) {
      throw new AdminError(400, 'invalid_overlay_id', 'An overlay id is 1 to 64 of A-Z, a-z, 0-9, _ and -');
    }
    return { connection: name, overlay };
  }));

  app.post(`${base}/cubestore/sql`, auth, json, runSql('cubestore-sql', () => ({ cubeStore: true })));

  // The model's own tables in Cube Store: what a run may read, without the catalog of every model.
  app.get(`${base}/cubestore/tables`, auth, handle('cubestore-tables', async (req, res) => {
    const model = modelOf(req);
    await requireModel(model);
    try {
      res.json({ model, ...await runtime.cubeStoreTables(model) });
    } catch (e) {
      if (e instanceof SqlRunError) {
        throw new AdminError(SQL_STATUS[e.code], e.code, e.message);
      }
      throw e;
    }
  }));

  // A statement's result columns and types, without its rows: the database's own describe, or the statement run to answer none.
  app.post(`${base}/connections/:name/describe`, auth, json, runSql(
    'describe',
    (req) => ({ connection: connectionNameOf(req) }),
    describeSchema,
    async (model, target, body) => {
      const answer = await runtime.describeSql(model, (target as { connection: string }).connection, body);
      // Its columns and how they were found; no rows.
      return {
        columns: answer.columns, method: answer.describe, durationMs: answer.durationMs, statement: answer.statement, redactedSql: answer.redactedSql,
      };
    },
  ));

  /**
   * Streams rows of a stored connection as NDJSON (`sql/export.ts`), gzipped
   * where the client accepts it: an export's, or a procedure's. A failure
   * before the first line is answered as a SQL run's is; one after, as the
   * last line. `source` names what it streams for the log, never by its SQL
   * or values; `statement` whether a failure answers what ran (redacted).
   * The body is already checked (by `streamRows`, or a ticket's redeem);
   * `extra` goes on its log lines.
   */
  const streamTo = async (
    req: Request,
    res: Response,
    model: string,
    name: string,
    body: any,
    describe: DescribeRows,
    execute: ExecuteRows,
    extra: Record<string, unknown> = {},
  ) => {
    const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    let out: (NodeJS.WritableStream & { writableLength: number }) | null = null;
    const start = () => {
      if (!out) {
        res.status(200);
        res.set('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.set('Cache-Control', 'no-store');
        res.on('error', () => undefined);
        if (gzip) {
          res.set('Content-Encoding', 'gzip');
          const zipped = zlib.createGzip();
          zipped.on('error', () => undefined);
          zipped.pipe(res);
          out = zipped;
        } else {
          out = res;
        }
      }
      return out;
    };
    const fetch = exportFetchFromEnv();
    const unsent = (to: NodeJS.WritableStream & { writableLength: number }) => to.writableLength + (to === res ? 0 : res.writableLength);
    // Between batches: while more than a batch waits unsent, the run waits for the client to take it,
    // up to EXPORT_STALL_MS without a drain (then `false`: it has stopped reading).
    const caughtUp = async (): Promise<boolean> => {
      const to = out;
      while (to && unsent(to) > fetch.bytes && !res.destroyed) {
        const drained = await new Promise<boolean>((resolve) => {
          let done: (value: boolean) => void = resolve;
          const onDrain = () => done(true);
          const onClose = () => done(true);
          const timer = setTimeout(() => done(false), EXPORT_STALL_MS);
          done = (value) => {
            clearTimeout(timer);
            to.removeListener('drain', onDrain);
            res.removeListener('close', onClose);
            resolve(value);
          };
          to.once('drain', onDrain);
          res.once('close', onClose);
        });
        if (!drained) {
          return false;
        }
      }
      return true;
    };
    // `false` once more waits unsent than the cap: the client doesn't keep up.
    const lines = new LineWriter((text) => {
      const to = start();
      to.write(text);
      return unsent(to) < EXPORT_MAX_BUFFERED;
    });
    const rows = new ExportRows((line) => lines.write(line), fetch, caughtUp);
    let finished = false;
    // The client gone: its run stops.
    res.on('close', () => {
      if (!finished) {
        runtime.cancelSql(model, body.runId).catch(() => undefined);
      }
    });
    const started = Date.now();
    const { source, statement: answersStatement } = describe(body);
    const logged = {
      model, target: name, runId: body.runId, source, ...extra,
    };
    const last = (line: object) => {
      finished = true;
      lines.flush();
      start().end(`${JSON.stringify(line)}\n`);
    };
    logger('xcube: export started', logged);
    try {
      const answer = await execute(model, name, body, rows);
      if (rows.slow) {
        const message = `The client read too slowly: over ${EXPORT_MAX_BUFFERED} bytes waited unsent, or none was taken for ${EXPORT_STALL_MS / 1000} s`;
        logger('xcube: export', { ...logged, outcome: 'client_too_slow', rows: rows.count, durationMs: Date.now() - started, error: message });
        last({ error: { code: 'client_too_slow', message } });
        return;
      }
      rows.finishColumns();
      const ignored = answer.ignoredResultSets === undefined ? {} : { ignoredResultSets: answer.ignoredResultSets };
      // A linked run's: what each step changed, after the commit.
      const steps = answer.steps ? { steps: answer.steps } : {};
      logger('xcube: export', {
        ...logged, outcome: 'ok', rows: rows.count, durationMs: answer.durationMs, ...ignored, ...steps,
      });
      last({ end: { rows: rows.count, durationMs: answer.durationMs, ...ignored, ...steps } });
    } catch (e) {
      if (e instanceof ExportError && !out) {
        throw new AdminError(400, e.code, e.message);
      }
      if (!(e instanceof SqlRunError)) {
        if (out) {
          last({ error: { code: 'internal', message: 'The export failed' } });
          logger('xcube: export', { ...logged, outcome: 'internal', rows: rows.count, durationMs: Date.now() - started, error: String((e as any)?.message ?? e) });
          return;
        }
        throw e;
      }
      // A linked run's failure: where in it.
      const at = e.part ? { part: e.part, index: e.index } : {};
      // A failure at error level, with the database's own words; a cancel is no failure.
      logger('xcube: export', {
        ...logged,
        outcome: e.code,
        rows: rows.count,
        durationMs: Date.now() - started,
        ...at,
        ...(e.code === 'cancelled' ? {} : { error: e.message }),
        ...(e.databaseMessage ? { databaseMessage: e.databaseMessage } : {}),
      });
      if (out) {
        last({
          error: {
            code: e.code, message: e.message, rows: rows.count, ...(e.reason ? { reason: e.reason } : {}), ...at,
          },
        });
        return;
      }
      finished = true;
      const status = SQL_STATUS[e.code];
      if (status === 503 && e.code !== 'driver_unavailable') {
        res.set('Retry-After', '5');
      }
      res.status(status).json({
        error: e.message,
        code: e.code,
        ...(e.reason ? { reason: e.reason } : {}),
        ...at,
        // A statement's export, or a procedure's: what its SQL run would say of it, its values never among it.
        ...(!answersStatement ? {} : {
          ...(e.refused ? { refused: e.refused } : {}),
          statement: e.statement,
          redactedSql: e.redactedSql,
        }),
      });
    }
  };

  /** A streamed route: its body checked against `schema`, for a model xcube holds, then streamed (`streamTo`). */
  const streamRows = (route: string, schema: Joi.ObjectSchema, describe: DescribeRows, execute: ExecuteRows) => handle(route, async (req, res) => {
    const model = modelOf(req);
    const name = connectionNameOf(req);
    const body = valid<any>(schema, req.body);
    await requireModel(model);
    await streamTo(req, res, model, name, body, describe, execute);
  });

  // What an export streams and a ticket may name: a table, or the rows of a caller's SELECT (`sql`, its parameters bound).
  const exportRows = {
    schema: exportSchema,
    // A table by its name; a statement never by its SQL or values.
    describe: ((body) => (body.sql === undefined
      ? { source: [body.schema, body.table].filter((n) => n !== undefined).join('.'), statement: false }
      : { source: 'statement', statement: true })) as DescribeRows,
    execute: ((model, name, body, rows) => (body.sql === undefined
      ? runtime.exportTable(model, name, body, rows)
      : runtime.exportStatement(model, name, body, rows))) as ExecuteRows,
  };

  // The first result set of a procedure the connection allows, its arguments bound (`sql/procedures.ts`).
  const procedureRows = {
    schema: procedureSchema,
    describe: ((body) => ({ source: `procedure ${body.procedure}`, statement: true })) as DescribeRows,
    execute: ((model, name, body, rows) => runtime.exportProcedure(model, name, body, rows)) as ExecuteRows,
  };

  app.post(`${base}/connections/:name/export`, auth, json, streamRows('export', exportRows.schema, exportRows.describe, exportRows.execute));

  app.post(`${base}/connections/:name/procedure`, auth, json, streamRows('procedure', procedureRows.schema, procedureRows.describe, procedureRows.execute));

  /**
   * Export tickets (`security/tickets.ts`, wechart's AC-8975). A service
   * token mints one for one export, or one procedure's rows, named whole and
   * checked as its route checks it; the ticket alone then runs it, once, on
   * any instance, answered exactly as that route answers. A refused ticket is
   * `401`: `ticket_required`, `invalid_ticket`, `ticket_expired` or
   * `ticket_used`. A `503` answer (busy, or a database out of reach) gives
   * the ticket back, to be presented again after `Retry-After`; any other
   * answer spends it.
   */
  const ticketed: Record<TicketRoute, typeof exportRows> = { export: exportRows, procedure: procedureRows };

  app.post(`${base}/connections/:name/export-tickets`, auth, json, handle('export-ticket', async (req, res) => {
    const model = modelOf(req);
    const name = connectionNameOf(req);
    const mint = valid<any>(ticketMintSchema, req.body);
    const route = mint.route as TicketRoute;
    const request = valid<any>(ticketed[route].schema, mint.request);
    await requireModel(model);
    const { ticket, expiresAt } = await runtime.mintExportTicket(model, name, route, request, mint.ttlSeconds);
    const { source } = ticketed[route].describe(request);
    logger('xcube: export ticket minted', {
      model, target: name, runId: request.runId, route, source, ticket: ticketRef(ticket), expiresAt: expiresAt.toISOString(),
    });
    res.status(201).set('Cache-Control', 'no-store').json({
      ticket, expiresAt: expiresAt.toISOString(), model, connection: name, route, runId: request.runId,
    });
  }));

  app.post(`${basePath}/v1/semantic/export-tickets/redeem`, handle('export-ticket-redeem', async (req, res) => {
    const refuse = (code: string, error: string) => {
      res.status(401).set('WWW-Authenticate', 'Bearer realm="xcube-export-ticket"').set('Cache-Control', 'no-store')
        .json({ error, code });
    };
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (!match || !isTicket(match[1])) {
      refuse('ticket_required', 'An export ticket is required, as Authorization: Bearer xct_…');
      return;
    }
    const ticket = ticketRef(match[1]);
    const claim = await runtime.claimExportTicket(match[1]);
    if ('refused' in claim) {
      logger('xcube: export ticket refused', { ticket, reason: claim.refused });
      if (claim.refused === 'expired') {
        refuse('ticket_expired', 'The export ticket has expired: mint another');
      } else if (claim.refused === 'claimed') {
        refuse('ticket_used', 'The export ticket has been used, or is in use: a ticket runs once');
      } else {
        refuse('invalid_ticket', 'Not an export ticket xcube minted');
      }
      return;
    }
    // Settled once the answer ends or the client goes: a 503 gives the ticket back, anything else spends it.
    let settled = false;
    const settle = () => {
      if (settled) {
        return;
      }
      settled = true;
      const busy = res.statusCode === 503;
      (busy ? runtime.releaseExportTicket(claim.id) : runtime.spendExportTicket(claim.id)).catch((e: any) => {
        logger('xcube: export ticket not settled', { ticket, released: busy, error: String(e?.message ?? e) });
      });
    };
    res.once('finish', settle);
    res.once('close', settle);
    const rows = ticketed[claim.route];
    const body = valid<any>(rows.schema, claim.request);
    await requireModel(claim.model);
    await streamTo(req, res, claim.model, claim.connection, body, rows.describe, rows.execute, { ticket, route: claim.route });
  }));

  /**
   * A linked run (`sql/linked.ts`): steps before the read, the read streamed
   * as an export's, steps after it, and the commit, in one transaction, on
   * a connection that allows updates. The `end` line, written after the
   * commit, says what each step changed; a failure names its `part` and
   * `index`. Logged without its SQL or values.
   */
  app.post(`${base}/connections/:name/linked-run`, auth, json, streamRows(
    'linked-run',
    linkedRunSchema,
    (body) => {
      let read = 'a table';
      if (body.read.procedure !== undefined) {
        read = 'a procedure';
      } else if (body.read.sql !== undefined) {
        read = 'a statement';
      }
      return { source: `linked run (${body.before.length} before, ${read}, ${body.after.length} after)`, statement: true };
    },
    (model, name, body, rows) => runtime.linkedRun(model, name, body, rows),
  ));

  app.get(`${base}/sql/runs/:runId`, auth, handle('sql-run', async (req, res) => {
    const model = modelOf(req);
    const { runId } = req.params;
    if (!RUN_ID.test(runId)) {
      throw new AdminError(400, 'bad_request', 'A run id is 1 to 64 of A-Z, a-z, 0-9, _ and -');
    }
    // A run this instance runs, or follows stopped, answers without the store, which a long query can leave slow:
    // its model was there when it started, and the credential was checked already.
    const here = runtime.sqlRunStateHere(model, runId);
    if (here) {
      res.json({ model, runId, ...here });
      return;
    }
    await requireModel(model);
    res.json({ model, runId, ...await runtime.sqlRunState(model, runId) });
  }));

  app.post(`${base}/sql/cancel`, auth, json, handle('sql-cancel', async (req, res) => {
    const model = modelOf(req);
    const body = valid<{ runId: string }>(sqlCancelSchema, req.body);
    await requireModel(model);
    const result = await runtime.cancelSql(model, body.runId);
    logger('xcube: SQL run cancel', { model, runId: body.runId, found: result.found });
    res.json({ model, runId: body.runId, ...result });
  }));

  app.put(`${base}/overlays/:id`, auth, json, handle('overlays', async (req, res) => {
    const model = modelOf(req);
    const id = overlayIdOf(req);
    const body = valid<any>(overlaySchema, req.body);
    const started = Date.now();
    const outcome = await runtime.putOverlay(model, id, body);
    logger('xcube: overlay pushed', {
      model,
      overlay: id,
      upserts: body.upserts.length,
      deletes: body.deletes.length,
      connections: body.connections.length,
      status: outcome.status,
      durationMs: Date.now() - started,
    });
    switch (outcome.status) {
      case 'unknown':
        throw new AdminError(404, 'unknown_model', `Unknown model "${model}"`);
      case 'mode':
        throw new AdminError(409, 'mode', `Model "${model}" holds a file set; overlays need items`);
      case 'too_many':
        throw new AdminError(409, 'too_many_overlays', `Model "${model}" holds as many overlays as it may (XCUBE_MAX_OVERLAYS)`);
      case 'conflict':
        throw new AdminError(409, 'conflict', `Overlay "${id}" isn't at the push's baseVersion`, { currentVersion: outcome.current });
      case 'invalid':
        throw new AdminError(422, 'invalid_items', 'The overlay doesn\'t apply to what is published now', {
          errors: outcome.errors,
          cubeMessage: outcome.cubeMessage,
        });
      default:
        res.status(outcome.status === 'created' ? 201 : 200).json({
          model,
          id,
          version: outcome.overlay.version,
          created: outcome.status === 'created',
          revision: outcome.revision,
          expiresAt: outcome.overlay.expiresAt.toISOString(),
          items: outcome.items,
        });
    }
  }));

  app.get(`${base}/overlays/:id`, auth, handle('overlays', async (req, res) => {
    const model = modelOf(req);
    const status = await runtime.overlayStatus(model, overlayIdOf(req));
    if (!status) {
      throw new AdminError(404, 'unknown_overlay', 'No such overlay: it expired, was dropped, or never was');
    }
    res.json(status);
  }));

  app.delete(`${base}/overlays/:id`, auth, handle('overlays', async (req, res) => {
    const model = modelOf(req);
    const id = overlayIdOf(req);
    const dropped = await runtime.deleteOverlay(model, id);
    logger('xcube: overlay dropped', { model, overlay: id, existed: dropped });
    res.status(204).end();
  }));
}
