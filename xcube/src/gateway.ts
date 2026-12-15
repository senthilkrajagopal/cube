import crypto from 'crypto';
import bodyParser from 'body-parser';
import type {
  Application as ExpressApplication,
  NextFunction,
  Request as ExpressRequest,
  RequestHandler,
  Response as ExpressResponse,
} from 'express';
import type Joi from 'joi';
import { getEnv } from '@cubejs-backend/shared';
import {
  ApiGateway,
  ApiGatewayOptions,
  ContextToApiScopesFn,
  CubejsHandlerError,
  Request,
  RequestContext,
  UserError,
} from '@cubejs-backend/api-gateway';
import { SQLServer, type SQLServerConstructorOptions } from '@cubejs-backend/api-gateway/dist/src/sql-server';
import {
  transformCube,
  transformDimension,
  transformJoins,
  transformMeasure,
  transformPreAggregations,
  transformSegment,
} from '@cubejs-backend/api-gateway/dist/src/helpers/transform-meta-extended';

import {
  dataSourceColumnsRequestSchema,
  DataSourceScaffoldRequest,
  dataSourceScaffoldRequestSchema,
  dataSourceSchemasRequestSchema,
  DataSourceTableRefsRequest,
  DataSourceTablesRequest,
  dataSourceTablesRequestSchema,
  matchesSearch,
  pageOfTables,
} from './requests';
import type { DataSourceDescription, DataSourceIntrospectionApi } from './types';
import { PreAggregations } from '@cubejs-backend/query-orchestrator';
import { initAdminRoutes } from './admin/routes';
import { isCompanion } from './calcs/companions';
import { CalculationError } from './calcs/requests';
import { modelSchemaSuffix, QUEUE_HEART_BEAT_S } from './config';
import { STOPPED } from './builds/stop';
import { Connections } from './connections/connections';
import { engineCodeOf } from './connections/engine';
import {
  MODULE_KEY, OVERLAY_ID, OverlaySourceError, type XcubeRuntime,
} from './runtime/runtime';
import { isMetaAnswer, writeJson, writeNdjson } from './json-stream';
import { metaScopeOf, MetaScopeError, scopedMeta, type MetaScope } from './meta-scope';
import { relationNames } from './sql/classify';
import { ROLE_KEY } from './security/verifier';
import { httpMetrics } from './metrics/http';
import {
  definitionOf, joinedCubes, keysOf, measuresOver, rowSetDialect, rowSetQuery, RowSetError, selfAggregating, unsupportedMeasure, viewMemberFor,
} from './rowset';

/** A UUID derived from text, for the compiler id of a merged meta (the SQL API wants a UUID). */
function uuidOf(text: string): string {
  const h = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const variant = '89ab'[parseInt(h[16], 16) % 4];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Every cube of a meta config, and every member, each marked `public` as
 * Cube shows it (a cube set `public: false` hides every member): what the
 * admin meta gives with `hidden=true`, so a reader of the whole model (a
 * rollup's schedule) finds the cubes a user's `/v1/meta` never lists.
 */
function allMembersOf(cubes: any[]): any[] {
  const marked = (cubeVisible: boolean) => (item: any) => ({ ...item, public: cubeVisible && item.isVisible !== false });
  return cubes.map(({ config }) => {
    const visible = config.isVisible !== false;
    return {
      ...config,
      public: visible,
      measures: config.measures?.map(marked(visible)),
      dimensions: config.dimensions?.map(marked(visible)),
      segments: config.segments?.map(marked(visible)),
    };
  });
}

/** A cube's (or view's) config without quick calculations' companions: they are never listed. */
function withoutCompanions(config: any): any {
  if (!config || !Array.isArray(config.measures) || !config.measures.some((m: any) => isCompanion(String(m?.name)))) {
    return config;
  }
  return { ...config, measures: config.measures.filter((m: any) => !isCompanion(String(m?.name))) };
}

/** A meta answer without companions. */
function hidingCompanions(res: (body: any, options?: any) => any) {
  return (body: any, options?: any) => res(
    body && Array.isArray(body.cubes) ? { ...body, cubes: body.cubes.map(withoutCompanions) } : body,
    options,
  );
}

/** An entry of a model's pre-aggregation build queue (`XcubeApiGateway.ownQueue`). */
export interface QueueEntry {
  /** What cancels it. */
  key: string;
  dataSource: string;
  /** The published name, `cube.preAggregation`. */
  preAggregation: string | null;
  /** The table, a partition's for a partitioned rollup, `schema.table`. */
  table: string;
  /** The version of it the build writes. */
  targetTable: string | null;
  partition: { start: string | null; end: string | null } | null;
  status: 'queued' | 'processing';
  /** Cube found it stalled or orphaned: it goes at the queue's next reconcile. */
  stalled: boolean;
  addedAt: string | null;
  requestId: string | null;
  startedBy: 'scheduler' | 'jobs' | 'query';
  /** The jobs request's token for it, when one asked for it. */
  job: string | null;
}

/**
 * The cubes of a meta config with their public members, dropping those left
 * with none: what `/v1/meta` shows before any policy (ApiGateway's private
 * `filterVisibleItemsInMeta`, outside dev mode).
 */
function publicMembersOf(cubes: any[]): any[] {
  const visible = (item: any) => item.isVisible;
  return cubes
    .map(({ config }) => ({
      ...config,
      measures: config.measures?.filter(visible),
      dimensions: config.dimensions?.filter(visible),
      segments: config.segments?.filter(visible),
    }))
    .filter((config) => config.measures?.length || config.dimensions?.length || config.segments?.length);
}

/** How long a cancel waits for a processing build to stop: two of the queue's heartbeats, and some. */
const STOP_WAIT_MS = (QUEUE_HEART_BEAT_S * 2 + 4) * 1000;

/**
 * What came of a processing build the queue's cancel took out, from the
 * status its loader records: `stopped` (it failed as stopped), `failed` (it
 * failed of itself), `finished` (it landed: it was `building`, and its status
 * went), or `stopping` (none of those within the wait).
 */
export async function buildOutcome(
  status: () => Promise<{ status?: string; error?: string } | null>,
  waitMs = STOP_WAIT_MS,
): Promise<'stopped' | 'failed' | 'finished' | 'stopping'> {
  let building = false;
  for (const until = Date.now() + waitMs; ;) {
    const now = await status().catch(() => undefined);
    if (now?.status === 'failure') {
      return now.error === STOPPED ? 'stopped' : 'failed';
    }
    if (now?.status === 'building') {
      building = true;
    } else if (now === null && building) {
      return 'finished';
    }
    if (Date.now() >= until) {
      return 'stopping';
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
}

/** The API scope the introspection routes are in. */
export const INTROSPECTION_SCOPE = 'introspection';

/** All a service token may do on Cube's API: build pre-aggregations and browse data sources. */
export const SERVICE_SCOPES = ['jobs', INTROSPECTION_SCOPE];

/**
 * What a user token may never do: jobs and introspection are the service
 * credential's, and GraphQL's schema lists every cube, gated or not.
 */
export const NOT_FOR_USERS = ['jobs', INTROSPECTION_SCOPE, 'graphql'];

/**
 * The introspection of one data source, for one request, from the
 * orchestrator API Cube serves the request's context with.
 */
export type IntrospectionFactory = (
  orchestratorApi: any,
  dataSource: string,
  requestId?: string,
) => DataSourceIntrospectionApi;

type Handler = (req: Request, res: ExpressResponse) => Promise<void>;

function asyncHandler(handler: Handler): RequestHandler {
  return (req: ExpressRequest, res: ExpressResponse, next: NextFunction) => {
    handler(req as Request, res).catch(next);
  };
}

/** The row security Cube applied to a query: a cube denied it outright, and the members it masks. */
export interface QuerySecurity {
  denied: boolean;
  masked: { member: string; conditional: boolean }[];
}

/** Cube's name for the segment that denies a query a cube (`CompilerApi.applyRowLevelSecurity`). */
const DENIED_SEGMENT = 'rlsAccessDenied';

/**
 * The row security of a query as Cube rewrote it for its context. A
 * conditional mask's row filter is the policy's, values and all: only that
 * there is one is told.
 */
export function securityOf(query: any): QuerySecurity {
  return {
    denied: (query?.segments ?? []).some((s: any) => s && typeof s === 'object' && s.name === DENIED_SEGMENT),
    masked: (query?.maskedMembers ?? []).map(({ member, filter }: any) => ({ member, conditional: filter !== undefined })),
  };
}

/**
 * Cube's API gateway with the data source introspection routes added, under
 * `{basePath}/v1/introspection/data-sources`, in the `introspection` API
 * scope. Every other route is Cube's own, unchanged.
 */
export class XcubeApiGateway extends ApiGateway {
  public constructor(
    apiSecret: string,
    compilerApi: (ctx: RequestContext) => Promise<any>,
    adapterApi: (ctx: RequestContext) => Promise<any>,
    logger: any,
    options: ApiGatewayOptions,
    protected readonly introspectionFor: IntrospectionFactory,
    protected readonly xcubeRuntime: () => XcubeRuntime | undefined = () => undefined,
    protected readonly groupsOf: (context: RequestContext) => Promise<string[]> = async () => [],
  ) {
    super(apiSecret, compilerApi, adapterApi, logger, options);
  }

  /**
   * Cube's SQL interface, behind `/v1/cubesql`: a statement naming a cube or
   * view in a folder the token's groups don't reach is refused before it
   * runs, as `/v1/load` refuses its query (403, naming the folder). The gate
   * keeps such a cube out of the token's view anyway, but Cube's SQL planner
   * would answer only that the table isn't found. Created inside Cube's
   * constructor: the runtime is read when a statement runs.
   */
  protected override createSQLServerInstance(options: SQLServerConstructorOptions): SQLServer {
    const gateway = this;
    return new (class extends SQLServer {
      public override async execSql(sqlQuery: string, stream: any, securityContext?: any, ...rest: any[]) {
        await gateway.refuseUnreachedRelations(sqlQuery, securityContext);
        return super.execSql(sqlQuery, stream, securityContext, ...rest);
      }
    })(this, options);
  }

  /** Refuses a SQL statement naming a cube or view whose folder the context's groups don't reach (`createSQLServerInstance`). */
  protected async refuseUnreachedRelations(sql: string, securityContext: any) {
    const runtime = this.xcubeRuntime?.();
    if (!runtime?.serving) {
      return;
    }
    const context = { securityContext } as unknown as RequestContext;
    const refused = runtime.refusedFolderOf(relationNames(sql), context, await this.groupsOf(context));
    if (refused) {
      throw new CubejsHandlerError(403, 'Forbidden', `None of these groups reaches folder ${refused.folderId} (${refused.cube})`);
    }
  }

  /**
   * A refusal that says to try again is answered as one: 503, with
   * `Retry-After`, however it reached Cube's error handling (an error from
   * building a driver comes back through Cube's queue as a 400 or a 500).
   * A meta answer is written a cube at a time (`writeJson`): a model of
   * many wide cubes outgrows the one string `res.json` would make of it.
   */
  protected override resToResultFn(res: ExpressResponse) {
    const result = super.resToResultFn(res);
    return async (message: any, options: { status?: number } = {}) => {
      if ((options.status ?? 200) >= 400 && typeof message?.error === 'string' && message.error.includes(Connections.CHANGING)) {
        res.set('Retry-After', '2');
        return result(message, { status: 503 });
      }
      if ((options.status ?? 200) < 300 && isMetaAnswer(message)) {
        return writeJson(res as any, message, options.status);
      }
      return result(message, options);
    };
  }

  /** The queries Cube rewrote for a dry run in progress, by its context (`dryRun`). */
  protected readonly dryRunQueries = new WeakMap<object, { queries?: any[] }>();

  /**
   * A dry run also answers `security`, for each of its `normalizedQueries` in
   * order: the row security Cube applies to it for this context, as
   * `/v1/load` would run it (`securityOf`). Cube's `normalizedQueries` are
   * the queries as asked, before it. A masked member is named as Cube masks
   * it: through a view, the cube's member the view's reads.
   */
  protected override async dryRun(args: Parameters<ApiGateway['dryRun']>[0]) {
    const { context, res } = args;
    const held: { queries?: any[] } = {};
    this.dryRunQueries.set(context, held);
    try {
      await super.dryRun({
        ...args,
        res: (message: any, extra?: { status: number }) => res(
          (extra?.status ?? 200) < 400 && Array.isArray(message?.normalizedQueries) && held.queries
            ? { ...message, security: held.queries.map(securityOf) }
            : message,
          extra,
        ),
      });
    } finally {
      this.dryRunQueries.delete(context);
    }
  }

  protected override async getNormalizedQueries(
    inputQuery: Parameters<ApiGateway['getNormalizedQueries']>[0],
    context: RequestContext,
    persistent = false,
    memberExpressions = false,
    cacheMode?: Parameters<ApiGateway['getNormalizedQueries']>[4],
  ) {
    const normalized = await this.gatedNormalizedQueries(inputQuery, context, persistent, memberExpressions, cacheMode);
    const held = this.dryRunQueries.get(context);
    if (held) {
      held.queries = normalized[1];
    }
    return normalized;
  }

  /**
   * A query naming a cube or view in a folder the context's groups don't
   * reach is refused plainly, naming the folder (403), before Cube's own
   * refusal: a hidden member, answered 500.
   */
  protected async gatedNormalizedQueries(
    inputQuery: Parameters<ApiGateway['getNormalizedQueries']>[0],
    context: RequestContext,
    persistent: boolean,
    memberExpressions: boolean,
    cacheMode?: Parameters<ApiGateway['getNormalizedQueries']>[4],
  ) {
    const runtime = this.xcubeRuntime();
    if (runtime?.serving) {
      const groups = await this.groupsOf(context);
      // GET /v1/sql and /v1/dry-run hand the query on as the string they were given.
      let parsed: unknown = inputQuery;
      if (typeof inputQuery === 'string') {
        try {
          parsed = JSON.parse(inputQuery);
        } catch {
          // Not JSON: Cube refuses it as it does.
        }
      }
      const queries = Array.isArray(parsed) ? parsed : [parsed];
      for (const query of queries) {
        const refused = runtime.refusedFolder(query, context, groups);
        if (refused) {
          throw new CubejsHandlerError(403, 'Forbidden', `None of these groups reaches folder ${refused.folderId} (${refused.cube})`);
        }
      }
      // Quick calculations: each query asks for its companions in place of their measures.
      if (queries.some((query: any) => query && typeof query === 'object' && query.calculations !== undefined)) {
        const planned: any[] = [];
        for (const query of queries) {
          planned.push(query && typeof query === 'object' && query.calculations !== undefined
            ? (await runtime.planQueryCalculations(query, context)).query
            : query);
        }
        return super.getNormalizedQueries(Array.isArray(parsed) ? planned : planned[0], context, persistent, memberExpressions, cacheMode);
      }
    }
    return super.getNormalizedQueries(inputQuery, context, persistent, memberExpressions, cacheMode);
  }

  /**
   * A query's calculations that can't be computed are answered `400`, each
   * with its reason; so is a row-set Cube can't build. An engine error keeps
   * its code, as `engineCode` beside its message (`engineCodeOf`).
   */
  public override handleError(options: Parameters<ApiGateway['handleError']>[0]) {
    const { e, context, requestStarted } = options;
    const res: typeof options.res = (message: any, extra?: any) => {
      if (message && typeof message === 'object' && typeof message.error === 'string') {
        const { message: error, code } = engineCodeOf(message.error);
        if (code) {
          return options.res({ ...message, error, engineCode: code }, extra);
        }
      }
      return options.res(message, extra);
    };
    if (e instanceof RowSetError) {
      this.log({ type: 'Invalid row-set', error: e.message, duration: this.duration(requestStarted) } as any, context);
      res({ error: e.message, code: e.code, ...(e.refusals ? { refusals: e.refusals } : {}) }, { status: 400 });
      return;
    }
    if (e instanceof CalculationError) {
      this.log({ type: 'Invalid calculations', error: e.message, duration: this.duration(requestStarted) } as any, context);
      res({ error: e.message, code: 'invalid_calculation', calculations: e.refusals }, { status: 400 });
      return;
    }
    super.handleError({ ...options, res });
  }

  public override initApp(app: ExpressApplication) {
    // First: every route on this port, Cube's and xcube's, is counted (`metrics/http.ts`).
    // The runtime is read per request: Cube builds the gateway before it is set.
    app.use(httpMetrics({
      models: () => this.xcubeRuntime()?.followedModels() ?? [],
      ofRequest: (req) => this.xcubeRuntime()?.modelOfContext({ securityContext: req.securityContext }),
    }));
    // Before Cube's routes, so that Cube's error middleware, which it adds
    // last, also answers for these.
    this.initIntrospectionRoutes(app);
    this.initRowSetRoute(app);
    this.initMetaRoutes(app);
    const runtime = this.xcubeRuntime();
    if (runtime) {
      initAdminRoutes(app, this.basePath, runtime, (type, params) => this.log({ type, ...params }), {
        meta: (model, extended, options) => this.ownMeta(model, extended, options),
        partitions: (model, query) => this.ownPartitions(model, query),
        queue: (model) => this.ownQueue(model),
        cancel: (model, keys, processing) => this.ownCancel(model, keys, processing),
      });
      // Before Cube's jobs route: each job's context names the module its pre-aggregations are in.
      app.post(`${this.basePath}/v1/pre-aggregations/jobs`, (req: ExpressRequest, res: ExpressResponse, next: NextFunction) => {
        const outside = this.jobsOutsideModel(runtime, req);
        if (outside) {
          res.status(403).json({ error: outside });
          return;
        }
        this.fanOutJobs(runtime, req.body);
        this.recordJobTokens(runtime, req, res);
        next();
      });
    }
    super.initApp(app);
  }

  /**
   * A service token naming a model builds only that model's pre-aggregations:
   * why, when a jobs `post` names contexts of another. Cube's own check
   * verifies the token after this; one that doesn't verify here is left to it.
   */
  protected jobsOutsideModel(runtime: XcubeRuntime, req: ExpressRequest): string | undefined {
    const contexts = req.body?.action === 'post' ? req.body?.selector?.contexts : undefined;
    const token = this.extractAuthorizationHeaderWithSchema(req as Request);
    if (!runtime.serving || !Array.isArray(contexts) || !token) {
      return undefined;
    }
    let model: string | undefined;
    try {
      ({ model } = runtime.verifier.verifyServiceToken(token));
    } catch {
      return undefined;
    }
    const { modelClaim } = runtime.servingOptions;
    return model !== undefined && contexts.some((context: any) => context?.securityContext?.[modelClaim] !== model)
      ? `This service token is for model "${model}" and builds only its pre-aggregations`
      : undefined;
  }

  /**
   * A jobs `post` builds pre-aggregations for each context of its selector;
   * a model served in modules gets one context per module that holds them,
   * the module named in the security context, where jobs keep it.
   */
  protected fanOutJobs(runtime: XcubeRuntime, body: any) {
    const selector = body?.action === 'post' ? body.selector : undefined;
    if (!runtime.serving || !selector || !Array.isArray(selector.contexts)) {
      return;
    }
    selector.contexts = selector.contexts.flatMap((context: any) => {
      const modules = runtime.jobModules(context?.securityContext, selector);
      return modules
        ? modules.map((id) => ({ ...context, securityContext: { ...context.securityContext, [MODULE_KEY]: id } }))
        : [context];
    });
  }

  /** The jobs requests' tokens still being recorded, by model: the build queue waits for them (`ownQueue`). */
  protected readonly recordingJobs = new Map<string, Set<Promise<void>>>();

  /**
   * The tokens a jobs `post` answers are recorded by the version of a table
   * each builds, for the build queue to name them: read from Cube's own job
   * records, once the answer is on its way. Never in its way.
   */
  protected recordJobTokens(runtime: XcubeRuntime, req: ExpressRequest, res: ExpressResponse) {
    const contexts = req.body?.action === 'post' ? req.body?.selector?.contexts : undefined;
    if (!runtime.serving || !Array.isArray(contexts)) {
      return;
    }
    const { modelClaim } = runtime.servingOptions;
    const models = [...new Set(contexts.map((c: any) => c?.securityContext?.[modelClaim]).filter((m: unknown): m is string => typeof m === 'string'))];
    if (!models.length) {
      return;
    }
    const json = res.json.bind(res);
    res.json = (body: any) => {
      if (res.statusCode < 400 && Array.isArray(body) && body.length) {
        const recording = this.recordJobs(runtime, models, body.filter((t: unknown): t is string => typeof t === 'string')).catch((e: any) => {
          this.log({ type: 'xcube: a jobs request\'s tokens could not be recorded', error: e?.message ?? String(e) } as any);
        });
        for (const model of models) {
          const pending = this.recordingJobs.get(model) ?? new Set();
          this.recordingJobs.set(model, pending.add(recording));
        }
        recording.finally(() => {
          for (const model of models) {
            const pending = this.recordingJobs.get(model);
            pending?.delete(recording);
            if (!pending?.size) {
              this.recordingJobs.delete(model);
            }
          }
        });
      }
      return json(body);
    };
  }

  protected async recordJobs(runtime: XcubeRuntime, models: string[], tokens: string[]) {
    const { modelClaim } = runtime.servingOptions;
    const found: { model: string; token: string; requestId: string | null; targetTable: string }[] = [];
    for (const model of models) {
      const jobs = await this.refreshScheduler().getCachedBuildJobs(await runtime.adminContext(model), tokens);
      for (const { job, token } of jobs) {
        if (job?.target && job.context?.securityContext?.[modelClaim] === model) {
          found.push({ model, token, requestId: job.request ?? null, targetTable: job.target });
        }
      }
    }
    await runtime.recordBuildJobs(found);
  }

  /**
   * `DELETE /v1/running-query/:requestId` from any instance on the queue.
   * Cube looks for the request only in the queues this process has opened,
   * each opened by its first query to that data source, so an instance that
   * has served none of the model would answer `[]` and cancel nothing. The
   * context's queues are opened first: they read the shared queue.
   */
  public override async cancelQuery(args: Parameters<ApiGateway['cancelQuery']>[0]) {
    try {
      await this.openQueues(args.context);
    } catch (e: any) {
      this.log({ type: 'Queues of a cancel not opened', error: (e.stack || e).toString() }, args.context);
    }
    return super.cancelQuery(args);
  }

  /** Opens the query and pre-aggregation queues of each data source a context's orchestrator serves. */
  protected async openQueues(context: RequestContext) {
    const declared = getEnv('dataSources');
    const names = new Set<string>(declared.length ? declared : ['default']);
    const runtime = this.xcubeRuntime();
    const model = runtime?.modelOfContext(context);
    if (runtime && model) {
      (await runtime.dataSourcesServing(model)).forEach((name) => names.add(name));
      runtime.overlayConnectionsOf(context, { strict: false })?.connections.forEach((_c, name) => names.add(name));
    }
    const orchestrator = (await this.getAdapterApi(context)).getQueryOrchestrator();
    for (const name of names) {
      await orchestrator.getQueryCache().getQueue(name);
      await orchestrator.getPreAggregations().getQueue(name);
    }
  }

  /**
   * A model's pre-aggregation build queue in its served epoch: of each data
   * source it is served over, the builds in its rollup schema (a model
   * without connections shares its orchestrator with others), as Cube's
   * `/cubejs-system/v1/pre-aggregations/queue` lists them (not served under
   * xcube: it takes the playground secret), each naming its pre-aggregation.
   */
  public async ownQueue(model: string): Promise<QueueEntry[]> {
    const runtime = this.xcubeRuntime()!;
    const orchestratorApi = await this.getAdapterApi(await runtime.adminContext(model) as RequestContext);
    const suffix = modelSchemaSuffix(model);
    const entries: QueueEntry[] = [];
    for (const dataSource of await runtime.dataSourcesServing(model)) {
      const queued: any[] = await orchestratorApi.getPreAggregationQueueStates(dataSource);
      for (const item of queued) {
        const query = item?.query ?? {};
        const version = query.newVersionEntry;
        const table: string | undefined = version?.table_name ?? query.preAggregation?.tableName;
        if (typeof table === 'string' && table.split('.')[0].endsWith(suffix)) {
          const statuses: string[] = Array.isArray(item.status) ? item.status : [];
          const requestId: string | null = item.requestId ?? query.requestId ?? null;
          const partitioned = Boolean(query.preAggregation?.partitionGranularity);
          let startedBy: QueueEntry['startedBy'] = query.isJob ? 'jobs' : 'query';
          if (requestId?.startsWith('scheduler-')) {
            startedBy = 'scheduler';
          }
          entries.push({
            key: item.queryKey,
            dataSource,
            preAggregation: query.preAggregation?.preAggregationId ?? null,
            table,
            targetTable: version ? PreAggregations.targetTableName(version) : null,
            partition: partitioned ? { start: query.preAggregation.buildRangeStart ?? null, end: query.preAggregation.buildRangeEnd ?? null } : null,
            status: statuses.includes('active') ? 'processing' : 'queued',
            stalled: statuses.includes('stalled') || statuses.includes('orphaned'),
            addedAt: typeof item.addedToQueueTime === 'number' ? new Date(item.addedToQueueTime).toISOString() : null,
            requestId,
            startedBy,
            job: null,
          });
        }
      }
    }
    // The jobs requests' tokens, by the version each asked for: its own request's first. A request this
    // instance answered is named once its tokens are recorded, which its answer doesn't wait for.
    await Promise.all(this.recordingJobs.get(model) ?? []);
    const jobs = await runtime.buildJobsFor(model, [...new Set(entries.map((e) => e.targetTable).filter((t): t is string => t !== null))]);
    for (const entry of entries) {
      const asked = entry.targetTable ? jobs.get(entry.targetTable) ?? [] : [];
      entry.job = (asked.find((j) => j.requestId === entry.requestId) ?? asked[0])?.token ?? null;
    }
    return entries.sort((a, b) => (a.addedAt ?? '').localeCompare(b.addedAt ?? ''));
  }

  /**
   * Cancels entries of a model's build queue, by key: a queued one, and a
   * processing one only with `processing` (its instance stops it at its next
   * heartbeat). Says why any wasn't: processing, or already gone.
   */
  /**
   * Cancels entries of a model's build queue. A processing one is stopped by
   * the instance building it at its queue's next heartbeat (`builds/stop.ts`):
   * the answer waits for that, up to two heartbeats, and says what came of
   * it. A build that ended before the stop reached it made its version: it is
   * answered under `notCancelled`, `finished`.
   */
  public async ownCancel(model: string, keys: string[], processing: boolean): Promise<{
    cancelled: { key: string; preAggregation: string | null; status: 'queued' | 'processing'; build?: 'stopped' | 'failed' | 'stopping' }[];
    notCancelled: { key: string; reason: 'processing' | 'gone' | 'finished' }[];
  }> {
    const runtime = this.xcubeRuntime()!;
    const orchestratorApi = await this.getAdapterApi(await runtime.adminContext(model) as RequestContext);
    const entries = new Map((await this.ownQueue(model)).map((entry) => [entry.key, entry]));
    const cancelled: { key: string; preAggregation: string | null; status: 'queued' | 'processing'; build?: 'stopped' | 'failed' | 'stopping' }[] = [];
    const notCancelled: { key: string; reason: 'processing' | 'gone' | 'finished' }[] = [];
    const stopping: QueueEntry[] = [];
    for (const key of [...new Set(keys)]) {
      const entry = entries.get(key);
      if (!entry) {
        notCancelled.push({ key, reason: 'gone' });
      } else if (entry.status === 'processing' && !processing) {
        notCancelled.push({ key, reason: 'processing' });
      } else {
        await orchestratorApi.cancelPreAggregationQueriesFromQueue([key], entry.dataSource);
        if (entry.status === 'processing') {
          stopping.push(entry);
        } else {
          cancelled.push({ key, preAggregation: entry.preAggregation, status: entry.status });
        }
      }
    }
    const preAggregations = orchestratorApi.getQueryOrchestrator().getPreAggregations();
    const outcomes = await Promise.all(stopping.map((entry) => buildOutcome(
      () => (entry.targetTable ? preAggregations.getPreAggregationBuildStatus(entry.targetTable) : Promise.resolve(null)),
    )));
    stopping.forEach((entry, i) => {
      if (outcomes[i] === 'finished') {
        notCancelled.push({ key: entry.key, reason: 'finished' });
      } else {
        cancelled.push({ key: entry.key, preAggregation: entry.preAggregation, status: 'processing', build: outcomes[i] as 'stopped' | 'failed' | 'stopping' });
      }
    });
    return { cancelled, notCancelled };
  }

  /** Each `/v1/meta` request's scope, by its context (`initMetaRoutes`). */
  protected readonly metaScopes = new WeakMap<object, MetaScope>();

  /**
   * `/v1/meta` of a model served in modules: every module's own answer, merged;
   * with a scope naming cubes, only the modules holding them. Without members,
   * the answer is extended meta's (it has each cube's joins), trimmed.
   */
  public override async meta(args: Parameters<ApiGateway['meta']>[0]) {
    const scope = this.metaScopes.get(args.context);
    if (scope && !scope.members) {
      return this.scopedModuleMeta(args, scope, (context, res) => super.metaExtended({ ...args, context, res }));
    }
    return this.scopedModuleMeta(args, scope, (context, res) => super.meta({ ...args, context, res }));
  }

  public override async metaExtended(args: Parameters<ApiGateway['metaExtended']>[0]) {
    return this.scopedModuleMeta(args, this.metaScopes.get(args.context), (context, res) => super.metaExtended({ ...args, context, res }));
  }

  protected async scopedModuleMeta(
    args: { context: any; res: (body: any, options?: any) => any },
    scope: MetaScope | undefined,
    ask: (context: any, res: (body: any, options?: any) => any) => Promise<void>,
  ) {
    const runtime = this.xcubeRuntime();
    const served = runtime?.serving ? hidingCompanions(args.res) : args.res;
    const res = scope ? (body: any, options?: any) => served((options?.status ?? 200) < 300 ? scopedMeta(body, scope) : body, options) : served;
    const modules = runtime?.metaModules(args.context, scope?.cubes);
    if (!modules) {
      return ask(args.context, res);
    }
    return this.mergedMeta(modules, args.context, res, ask);
  }

  /**
   * `GET /v1/meta` as Cube answers it, and `POST /v1/meta` for a long list of
   * cubes: the same token, context and visibility, with a scope
   * (`metaScopeOf`): only some cubes, without members, as NDJSON.
   */
  protected initMetaRoutes(app: ExpressApplication) {
    const userMiddlewares: RequestHandler[] = [
      this.checkAuth,
      this.requestContextMiddleware,
      this.contextRejectionMiddleware,
      this.logNetworkUsage,
      this.requestLoggerMiddleware,
    ];
    const jsonParser = bodyParser.json({ limit: getEnv('maxRequestSize') });
    const answer = asyncHandler(async (req, res) => {
      let scope: MetaScope;
      try {
        scope = metaScopeOf(req.method, req.query as Record<string, unknown>, (req as any).body, req.get('accept'));
      } catch (e: any) {
        if (e instanceof MetaScopeError) {
          res.status(400).json({ error: e.message });
          return;
        }
        throw e;
      }
      const { context } = req as any;
      this.metaScopes.set(context, scope);
      const json = this.resToResultFn(res);
      const result = scope.format === 'ndjson'
        ? async (message: any, options: { status?: number } = {}) => ((options.status ?? 200) < 300 && isMetaAnswer(message)
          ? writeNdjson(res, message)
          : json(message, options))
        : json;
      if (scope.extended) {
        await this.metaExtended({ context, res: result, onlyViews: scope.onlyViews });
      } else {
        await this.meta({ context, res: result, onlyViews: scope.onlyViews });
      }
    });
    app.get(`${this.basePath}/v1/meta`, userMiddlewares, answer);
    app.post(`${this.basePath}/v1/meta`, jsonParser, userMiddlewares, answer);
  }

  /**
   * Asks each module, as Cube answers it (visibility is per cube, so the
   * union is what one model would answer), and merges: each cube and view
   * group once, join-graph components renumbered across modules, and a
   * compiler id derived from the modules'.
   */
  protected async mergedMeta(
    modules: string[],
    context: any,
    res: (body: any, options?: any) => any,
    ask: (context: any, res: (body: any, options?: any) => void) => Promise<void>,
  ) {
    const answers: any[] = [];
    for (const id of modules) {
      let body: any;
      let status = 200;
      await ask({ ...context, [MODULE_KEY]: id }, (b, options) => {
        body = b;
        status = options?.status ?? 200;
      });
      if (status !== 200) {
        return res(body, { status });
      }
      answers.push(body);
    }

    // A cube's join-graph component in every module holding it is one
    // component: joined through shared cubes, as one model's would be.
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      let root = x;
      while (parent.get(root) !== root) {
        root = parent.get(root)!;
      }
      return root;
    };
    const nodesOf = new Map<string, string[]>();
    answers.forEach((answer, i) => (answer?.cubes ?? []).forEach((cube: any) => {
      if (typeof cube.connectedComponent === 'number') {
        const node = `${i}:${cube.connectedComponent}`;
        if (!parent.has(node)) {
          parent.set(node, node);
        }
        nodesOf.set(cube.name, [...(nodesOf.get(cube.name) ?? []), node]);
      }
    }));
    nodesOf.forEach((nodes) => nodes.slice(1).forEach((node) => {
      const a = find(nodes[0]);
      const b = find(node);
      if (a !== b) {
        parent.set(b, a);
      }
    }));

    const cubes: any[] = [];
    const seen = new Set<string>();
    const numbers = new Map<string, number>();
    for (const answer of answers) {
      const fresh = (answer?.cubes ?? []).filter((cube: any) => !seen.has(cube.name));
      for (const cube of fresh) {
        seen.add(cube.name);
        const nodes = nodesOf.get(cube.name);
        if (nodes) {
          const root = find(nodes[0]);
          if (!numbers.has(root)) {
            numbers.set(root, numbers.size + 1);
          }
          cubes.push({ ...cube, connectedComponent: numbers.get(root) });
        } else {
          cubes.push(cube);
        }
      }
    }
    const merged: any = { cubes };
    const groups = new Map<string, any>();
    answers.forEach((a) => (a?.viewGroups ?? []).forEach((g: any) => groups.set(g.name, groups.get(g.name) ?? g)));
    if (groups.size) {
      merged.viewGroups = [...groups.values()];
    }
    if (answers.some((a) => a?.compilerId)) {
      merged.compilerId = uuidOf(answers.map((a) => a?.compilerId ?? '').join(','));
    }
    return res(merged);
  }

  /**
   * Cube's, and `introspection` besides: upstream refuses a scope it doesn't
   * know, so it is taken out of what `contextToApiScopes` grants before
   * Cube checks the rest, and put back after.
   *
   * A context xcube's verifier built is granted by its role: the service
   * credential jobs and introspection alone, a user never those or GraphQL.
   */
  protected override createContextToApiScopesFn(options: ApiGatewayOptions): ContextToApiScopesFn {
    const { contextToApiScopes } = options;
    const cubes: ContextToApiScopesFn = contextToApiScopes
      ? async (securityContext, defaultApiScopes) => {
        let granted = false;
        const upstream = super.createContextToApiScopesFn({
          ...options,
          contextToApiScopes: async (context, defaults) => {
            const scopes: any = await contextToApiScopes(context, defaults);
            if (!Array.isArray(scopes) || !scopes.includes(INTROSPECTION_SCOPE as any)) {
              return scopes;
            }

            granted = true;
            return scopes.filter(scope => scope !== INTROSPECTION_SCOPE as any);
          },
        });

        const scopes = await upstream(securityContext, defaultApiScopes);
        return granted ? [...scopes, INTROSPECTION_SCOPE as any] : scopes;
      }
      : super.createContextToApiScopesFn(options);

    return async (securityContext, defaultApiScopes) => {
      const runtime = this.xcubeRuntime?.();
      // Only xcube's verifier sets a role, and only while xcube serves models.
      const role = runtime?.serving ? securityContext?.[ROLE_KEY] : undefined;
      if (role === 'service') {
        return SERVICE_SCOPES as any;
      }
      const scopes = await cubes(securityContext, defaultApiScopes);
      if (role === 'user') {
        return scopes.filter((scope) => !NOT_FOR_USERS.includes(scope));
      }
      // Whatever signed it, GraphQL's schema would list a secured model's closed cubes.
      return runtime?.serving && runtime.secured(securityContext) ? scopes.filter((scope) => scope !== 'graphql') : scopes;
    };
  }

  /**
   * Cube's own check, behind xcube's when xcube serves models: RS256 tokens
   * are verified by xcube, others go to Cube's (read per request, as Cube
   * builds this before the runtime is set on the gateway).
   */
  protected override createCheckAuthFn(options: ApiGatewayOptions) {
    const cubes = super.createCheckAuthFn(options);
    return async (req: any, authorization?: string) => {
      const runtime = this.xcubeRuntime?.();
      if (!runtime?.serving) {
        return cubes(req, authorization);
      }
      await runtime.checkAuth(req, authorization, cubes);
      return { securityContext: req.securityContext };
    };
  }

  /**
   * Cube's log, but a token it refused is logged as a fingerprint: a
   * token carries groups and is good until it expires.
   */
  public override log(event: { type: string, [key: string]: any }, context?: Partial<RequestContext>) {
    if (typeof event?.token === 'string' && event.token) {
      const fingerprint = crypto.createHash('sha256').update(event.token, 'utf8').digest('hex').slice(0, 16);
      return super.log({ ...event, token: `sha256:${fingerprint}` }, context);
    }
    return super.log(event, context);
  }

  /**
   * A model's pre-aggregation partitions and their build state, as Cube's
   * `/cubejs-system/v1/pre-aggregations/partitions` answers (which isn't
   * served under xcube: it takes the playground secret), for the model's
   * active revision: asked of each module owning a named pre-aggregation,
   * or of every module, and merged.
   */
  public async ownPartitions(model: string, query: any): Promise<{ status: number; body: any }> {
    const runtime = this.xcubeRuntime()!;
    const context: any = await runtime.adminContext(model);
    const named: string[] = Array.isArray(query?.preAggregations)
      ? query.preAggregations.map((p: any) => p?.id).filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const modules = runtime.jobModules(context.securityContext, { preAggregations: named }) ?? ['all'];
    // Each module is asked for the pre-aggregations it owns; a name no module owns, of every one, for Cube to answer.
    const asked = modules.map((id) => ({
      id,
      mine: named.length && modules.length > 1
        ? query.preAggregations.filter((p: any) => [id, undefined].includes(runtime.moduleOfCube(model, String(p?.id).split('.')[0])))
        : query?.preAggregations,
    })).filter(({ mine }) => !named.length || mine?.length);
    const merged: any[] = [];
    const seen = new Set<string>();
    for (const { id, mine } of asked) {
      let answer: { status: number; body: any } = { status: 500, body: null };
      await super.getPreAggregationPartitions({
        // None named: every one (Cube's own route needs the list; empty means all).
        query: { ...query, preAggregations: mine ?? [] },
        context: { ...context, [MODULE_KEY]: id },
        res: (body: any, options?: any) => {
          answer = { status: options?.status ?? 200, body };
        },
      });
      if (answer.status !== 200) {
        return answer;
      }
      for (const partitions of answer.body?.preAggregationPartitions ?? []) {
        // A shared cube's copies are in several modules: its rollups once.
        const key = partitions?.preAggregation?.id ?? JSON.stringify(partitions?.preAggregation ?? null);
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(partitions);
        }
      }
    }
    return { status: 200, body: { preAggregationPartitions: merged } };
  }

  /**
   * A model's field list for wechart's own reads (Jobs, Schedules): its
   * active revision, merged across modules as `/v1/meta` is, but not
   * filtered by any group's policies, as it asks for no one. Behind the
   * admin routes' authentication; Cube's own routes have no such bypass.
   */
  public async ownMeta(
    model: string,
    extended: boolean,
    least: { revision?: number; res?: any; hidden?: boolean; scope?: MetaScope } = {},
  ): Promise<{ status: number; body: any }> {
    const runtime = this.xcubeRuntime()!;
    const { scope } = least;
    const context: any = await runtime.adminContext(model, { revision: least.revision, res: least.res });
    const modules = runtime.metaModules(context, scope?.cubes) ?? ['all'];
    let answer: { status: number; body: any } = { status: 500, body: null };
    await this.mergedMeta(modules, context, (body, options) => {
      const status = options?.status ?? 200;
      answer = { status, body: scope && status < 300 ? scopedMeta(body, { ...scope, extended }) : body };
    }, async (one, res) => {
      const compilerApi = await this.getCompilerApi(one);
      const metaConfig = await compilerApi.metaConfig(one, {
        requestId: one.requestId,
        includeCompilerId: !extended,
        includeViewGroups: !extended,
        skipVisibilityPatch: true,
      });
      const configs = (extended ? metaConfig : metaConfig.cubes).map((c: any) => ({ ...c, config: withoutCompanions(c.config) }));
      const visible = least.hidden ? allMembersOf(configs) : publicMembersOf(configs);
      if (!extended) {
        // Without members, each cube's joins instead (`scopedMeta` trims them to name and relationship).
        const definitions = scope?.members === false
          ? (await compilerApi.getCompilers({ requestId: one.requestId })).metaTransformer.cubeEvaluator.cubeDefinitions
          : null;
        res({
          cubes: definitions ? visible.map((cube: any) => ({ ...cube, joins: transformJoins(definitions[cube.name]?.joins) ?? [] })) : visible,
          ...(metaConfig.viewGroups?.length ? { viewGroups: metaConfig.viewGroups } : {}),
          compilerId: metaConfig.compilerId,
        });
        return;
      }
      const { cubeDefinitions } = (await compilerApi.getCompilers({ requestId: one.requestId })).metaTransformer.cubeEvaluator;
      res({
        cubes: visible.map((cube: any) => ({
          ...transformCube(cube, cubeDefinitions),
          measures: cube.measures?.map((measure: any) => ({ ...transformMeasure(measure, cubeDefinitions) })),
          dimensions: cube.dimensions?.map((dimension: any) => ({ ...transformDimension(dimension, cubeDefinitions) })),
          segments: cube.segments?.map((segment: any) => ({ ...transformSegment(segment, cubeDefinitions) })),
          joins: transformJoins(cubeDefinitions[cube.name]?.joins),
          preAggregations: transformPreAggregations(cubeDefinitions[cube.name]?.preAggregations),
        })),
      });
    });
    return answer;
  }

  /** `POST /v1/row-set`, as `/v1/load` is reached: the same token, context and policies (`rowSet`). */
  protected initRowSetRoute(app: ExpressApplication) {
    const userMiddlewares: RequestHandler[] = [
      this.checkAuth,
      this.requestContextMiddleware,
      this.contextRejectionMiddleware,
      this.logNetworkUsage,
      this.requestLoggerMiddleware,
    ];
    const jsonParser = bodyParser.json({ limit: getEnv('maxRequestSize') });
    app.post(`${this.basePath}/v1/row-set`, jsonParser, userMiddlewares, asyncHandler(async (req, res) => {
      await this.rowSet({ query: (req.body as any)?.query, context: (req as any).context, res: this.resToResultFn(res) });
    }));
  }

  /**
   * A query's row-set (`src/rowset.ts`): its rows before Cube aggregates
   * them, as SQL for its data source, with each measure's aggregate over
   * them. Policies apply as on `/v1/load`; with any, the rows they alone let
   * through are answered too (`policyRowSet`), over the same columns. Needs
   * the `data` and `sql` scopes: it reads rows, as SQL.
   */
  public async rowSet({ query, context, res }: { query: unknown; context: RequestContext; res: (message: any, extra?: any) => any }) {
    const requestStarted = new Date();
    try {
      await this.assertApiScope('data', context.securityContext);
      await this.assertApiScope('sql', context.securityContext);
      const asked = rowSetQuery(query);
      const compilerApi = await this.getCompilerApi(context);
      const normalized = async (q: any) => {
        const [, queries] = await this.getNormalizedQueries(q, context, true) as any;
        return queries[0];
      };
      const generatorOf = (n: any) => compilerApi.getSqlGenerator(this.coerceForSqlQuery({ ...n, disableExternalPreAggregations: true }, context));

      // The query as Cube answers it, policies on: what it joins, and how its measures aggregate.
      const asCube = await normalized(asked);
      const measures: unknown[] = asCube.measures ?? [];
      if (measures.some((m) => typeof m !== 'string')) {
        throw new RowSetError('A row-set\'s measures are members of the model, not expressions');
      }
      const { sqlGenerator, compilers } = await generatorOf(asCube);
      const grouped = sqlGenerator.newQueryWithoutNative();
      const plan = compilers.compiler.withQuery(grouped, () => {
        const evaluator = grouped.cubeEvaluator;
        const refusals: { member: string; reason: string }[] = [];
        const leavesOf: Record<string, string[]> = {};
        for (const measure of measures as string[]) {
          const reason = unsupportedMeasure(definitionOf(evaluator, 'measures', measure));
          if (reason) {
            refusals.push({ member: measure, reason });
          } else {
            const leaves: string[] = grouped.collectLeafMeasures(() => grouped.newMeasure(measure).measureSql());
            leavesOf[measure] = leaves.length ? leaves : [measure];
            for (const leaf of leavesOf[measure]) {
              const definition = definitionOf(evaluator, 'measures', leaf);
              const through = (leaf !== measure && unsupportedMeasure(definition)) || selfAggregating(definition);
              if (through) {
                refusals.push({ member: measure, reason: leaf === measure ? through : `it reads ${leaf}: ${through}` });
              }
            }
          }
        }
        if (refusals.length) {
          throw new RowSetError(
            `These measures can't be aggregated over a row-set: ${refusals.map((r) => r.member).join(', ')}`,
            'unsupported_measure',
            refusals,
          );
        }
        const cubes = joinedCubes(grouped);
        const keys = keysOf(grouped, cubes);
        const queried = [...(asked.dimensions ?? []), ...(asked.measures ?? []), ...(asked.timeDimensions ?? []).map((td: any) => td?.dimension)]
          .filter((m): m is string => typeof m === 'string');
        const views = [...new Set(queried.map((m) => m.split('.')[0]))].filter((c) => evaluator.evaluatedCubes?.[c]?.isView);
        const keyMembers: Record<string, string[]> = Object.fromEntries(Object.entries(keys)
          .map(([cube, paths]) => [cube, paths.map((p) => viewMemberFor(evaluator, views, 'dimensions', p))]));
        const leafMember: Record<string, string> = {};
        for (const leaf of new Set(Object.values(leavesOf).flat())) {
          leafMember[leaf] = viewMemberFor(evaluator, views, 'measures', leaf);
        }
        return { leavesOf, keyMembers, leafMember };
      });

      const unique = (list: string[]) => [...new Set(list)];
      const rowQuery = {
        ...asked,
        dimensions: unique([...(asked.dimensions ?? []), ...Object.values(plan.keyMembers).flat()]),
        measures: unique(Object.values(plan.leafMember)),
        ungrouped: true,
        order: [],
      };
      const policyQuery = {
        ...rowQuery,
        filters: [],
        segments: [],
        timeDimensions: (asked.timeDimensions ?? [])
          .filter((td: any) => td?.granularity)
          .map(({ dateRange: _dateRange, ...td }: any) => td),
      };
      const build = async (n: any) => {
        const { sqlGenerator: generator, compilers: built } = await generatorOf({ ...n, xcubeRowSet: true });
        const rows = built.createQuery(rowSetDialect(generator.constructor), {
          ...generator.options, useNativeSqlPlanner: false, plan: undefined, xcubeRowSet: true,
        });
        return built.compiler.withQuery(rows, () => {
          const [sql, params] = rows.buildSqlAndParams();
          if (rows.preAggregations.preAggregationsDescription().length) {
            throw new RowSetError('This query would read a pre-aggregation: a row-set reads its cubes\' own tables', 'pre_aggregation');
          }
          return { sql, params, aliasNameToMember: rows.aliasNameToMember as Record<string, string>, dataSource: rows.dataSource as string };
        });
      };

      const full = await normalized(rowQuery);
      const security = securityOf(full);
      const keyPaths = new Set(Object.values(plan.keyMembers).flat());
      const maskedKeys = security.masked.map((m) => m.member).filter((m) => keyPaths.has(m));
      if (maskedKeys.length) {
        throw new RowSetError(`A policy masks ${maskedKeys.join(', ')}: a row-set's keys must be their values`, 'masked_key');
      }
      const rowSet = await build(full);
      const policyOnly = await normalized(policyQuery);
      const policed = Boolean(policyOnly.filters?.length || policyOnly.segments?.length);
      const policyRowSet = policed ? await build(policyOnly) : undefined;
      if (policyRowSet && Object.keys(policyRowSet.aliasNameToMember).sort().join() !== Object.keys(rowSet.aliasNameToMember).sort().join()) {
        throw new Error('A row-set and its policy row-set have other columns');
      }

      const aliasOfMember = Object.fromEntries(Object.entries(rowSet.aliasNameToMember).map(([alias, member]) => [member, alias]));
      const keyAliases: Record<string, string[]> = Object.fromEntries(Object.entries(plan.keyMembers as Record<string, string[]>).map(([cube, paths]) => [cube, paths.map((p) => aliasOfMember[p])]));
      const measuresSql = compilers.compiler.withQuery(grouped, () => measuresOver(
        grouped,
        measures as string[],
        plan.leavesOf,
        (leaf) => aliasOfMember[plan.leafMember[leaf]],
        keyAliases,
      ));
      res({
        dataSource: rowSet.dataSource,
        dialect: await compilerApi.getDbType(rowSet.dataSource),
        rowSet: { sql: rowSet.sql, params: rowSet.params },
        ...(policyRowSet ? { policyRowSet: { sql: policyRowSet.sql, params: policyRowSet.params } } : {}),
        aliasToMember: rowSet.aliasNameToMember,
        keys: keyAliases,
        measures: measuresSql,
        security,
      });
    } catch (e: any) {
      this.handleError({ e, context, query, res, requestStarted } as any);
    }
  }

  protected initIntrospectionRoutes(app: ExpressApplication) {
    const userMiddlewares: RequestHandler[] = [
      this.checkAuth,
      this.requestContextMiddleware,
      this.contextRejectionMiddleware,
      this.logNetworkUsage,
      this.requestLoggerMiddleware,
    ];
    const jsonParser = bodyParser.json({ limit: getEnv('maxRequestSize') });
    const path = `${this.basePath}/v1/introspection/data-sources`;

    app.get(
      path,
      userMiddlewares,
      asyncHandler(async (req, res) => {
        await this.introspect(req, res, async (context) => ({
          dataSources: await this.dataSourceDescriptions(context),
        }));
      })
    );

    app.get(
      `${path}/:dataSource/schemas`,
      userMiddlewares,
      asyncHandler(async (req, res) => {
        await this.introspect(req, res, async (context) => {
          const { overlay, query } = this.overlayParam(req, context);
          const { search } = this.validRequest<{ search?: string }>(dataSourceSchemasRequestSchema, query);
          const introspection = await this.dataSourceIntrospection(context, req.params.dataSource, overlay);
          const schemas = await introspection.schemas();
          return {
            schemas: schemas.filter(name => matchesSearch(name, search)).map(name => ({ name })),
          };
        });
      })
    );

    app.get(
      `${path}/:dataSource/tables`,
      userMiddlewares,
      asyncHandler(async (req, res) => {
        await this.introspect(req, res, async (context) => {
          const { overlay, query } = this.overlayParam(req, context);
          const { schema, ...page } = this.validRequest<DataSourceTablesRequest>(
            dataSourceTablesRequestSchema,
            query,
          );
          const introspection = await this.dataSourceIntrospection(context, req.params.dataSource, overlay);
          return pageOfTables(await introspection.tables(schema), page);
        });
      })
    );

    app.post(
      `${path}/:dataSource/columns`,
      jsonParser,
      userMiddlewares,
      asyncHandler(async (req, res) => {
        await this.introspect(req, res, async (context) => {
          const { overlay } = this.overlayParam(req, context);
          const { tables } = this.validRequest<DataSourceTableRefsRequest>(
            dataSourceColumnsRequestSchema(),
            req.body,
          );
          const introspection = await this.dataSourceIntrospection(context, req.params.dataSource, overlay);
          return { tables: await introspection.columns(tables) };
        });
      })
    );

    app.post(
      `${path}/:dataSource/scaffold`,
      jsonParser,
      userMiddlewares,
      asyncHandler(async (req, res) => {
        await this.introspect(req, res, async (context) => {
          const { overlay } = this.overlayParam(req, context);
          const { tables, format } = this.validRequest<DataSourceScaffoldRequest>(
            dataSourceScaffoldRequestSchema(),
            req.body,
          );
          const introspection = await this.dataSourceIntrospection(context, req.params.dataSource, overlay);
          return { cubes: await introspection.scaffold(tables, { format }) };
        });
      })
    );
  }

  /**
   * Answers an introspection request with what `handler` returns, once the
   * context holds the `introspection` scope, and answers any error as every
   * other endpoint does.
   */
  protected async introspect(
    req: Request,
    res: ExpressResponse,
    handler: (context: RequestContext) => Promise<unknown>,
  ) {
    const response = this.resToResultFn(res);
    const requestStarted = new Date();
    const context = <RequestContext>req.context;

    try {
      await this.assertApiScope(INTROSPECTION_SCOPE as any, context?.securityContext);
      response(await handler(context), { status: 200 });
    } catch (e: any) {
      if (e instanceof OverlaySourceError) {
        // Refused as the SQL runner refuses: a code beside the message.
        response({ error: e.message, code: e.code }, { status: e.status });
        return;
      }
      this.handleError({
        e,
        context,
        query: { dataSource: req.params?.dataSource, ...req.query, ...req.body },
        res: response,
        requestStarted,
      });
    }
  }

  /**
   * `?overlay=<id>`: the data source is one that overlay brings. For the
   * service credential alone; the rest of the query string as the route
   * takes it.
   */
  protected overlayParam(req: Request, context: RequestContext): { overlay?: string; query: Record<string, unknown> } {
    const { overlay, ...query } = (req.query ?? {}) as Record<string, unknown>;
    if (overlay === undefined) {
      return { query };
    }
    if (typeof overlay !== 'string' || !OVERLAY_ID.test(overlay)) {
      throw new OverlaySourceError(400, 'invalid_overlay_id', 'An overlay id is 1 to 64 of A-Z, a-z, 0-9, _ and -');
    }
    if (!this.xcubeRuntime()?.serving || context?.securityContext?.[ROLE_KEY] !== 'service') {
      throw new OverlaySourceError(403, 'forbidden', 'An overlay\'s data sources are browsed with the service credential');
    }
    return { overlay, query };
  }

  protected validRequest<T>(schema: Joi.ObjectSchema, input: unknown): T {
    const { error, value } = schema.validate(input || {});
    if (error) {
      throw new UserError(`Invalid request: ${error.message || error.toString()}`);
    }

    return value;
  }

  /**
   * The data sources a client may browse: those declared in
   * `CUBEJS_DATASOURCES` (or just `default` when none are), and those the
   * data model names. The data model's are skipped when it doesn't compile,
   * so a broken model doesn't stop anyone browsing tables to fix it.
   */
  protected async dataSourceDescriptions(context: RequestContext): Promise<DataSourceDescription[]> {
    // A model served in modules is asked module by module, never compiled whole.
    const modules = this.xcubeRuntime()?.metaModules(context);
    const contexts = modules ? modules.map((id) => ({ ...context, [MODULE_KEY]: id })) : [context];
    const compilerApi = await this.getCompilerApi(contexts[0] as RequestContext);
    const declared = getEnv('dataSources');
    const names = new Set<string>(declared.length ? declared : ['default']);
    // A model's connections, browsable before any cube uses them.
    const runtime = this.xcubeRuntime();
    const model = runtime?.modelOfContext(context);
    if (runtime && model) {
      (await runtime.connections.of(model)).forEach((_c, name) => names.add(name));
    }

    try {
      for (const one of contexts) {
        const { dataSources } = await (await this.getCompilerApi(one as RequestContext))
          .dataSources(await this.getAdapterApi(one as RequestContext));
        dataSources.forEach(({ dataSource }) => names.add(dataSource));
      }
    } catch (e: any) {
      this.log({
        type: 'Data sources of the data model skipped',
        error: (e.stack || e).toString(),
      }, context);
    }

    return Promise.all([...names].sort().map(async (dataSource) => ({
      dataSource,
      dbType: await compilerApi.getDbType(dataSource),
    })));
  }

  /**
   * @throws CubejsHandlerError 404 when the data source isn't one the client may browse
   * @throws OverlaySourceError 404 when the overlay, or its data source, isn't there
   */
  protected async dataSourceIntrospection(
    context: RequestContext,
    dataSource: string,
    overlay?: string,
  ): Promise<DataSourceIntrospectionApi> {
    if (overlay !== undefined) {
      // The overlay's own data source, on its own orchestrator: never a published one of the same name.
      const pinned = await this.xcubeRuntime()!.overlaySourceContext(context, overlay, dataSource);
      return this.introspectionFor(await this.getAdapterApi(pinned), dataSource, context.requestId);
    }
    const known = await this.dataSourceDescriptions(context);
    if (!known.some(description => description.dataSource === dataSource)) {
      throw new CubejsHandlerError(404, 'Not Found', `Unknown data source: '${dataSource}'`);
    }

    return this.introspectionFor(await this.getAdapterApi(context), dataSource, context.requestId);
  }
}
