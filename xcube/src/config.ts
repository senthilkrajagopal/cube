import path from 'path';
import { FileRepository } from '@cubejs-backend/server-core';
import crypto from 'crypto';
import { assertDataSource, getEnv } from '@cubejs-backend/shared';

import { environmentTargetOf } from './connections/aliases';
import { DRIVERS, isDriverType } from './connections/drivers';
import { dialectFactory } from './model/dialects';
import { XcubeRuntime, type ServingOptions } from './runtime/runtime';
import { GATE_GROUP } from './security/marker';
import { xcubeLogger } from './logger';
import { observeCubeEvents } from './metrics/cube-events';

export interface XcubeConfigOptions {
  /** The security-context claim naming the model a request reads. Default `xcubeModel`. */
  modelClaim?: string;
  /**
   * The claim naming the oldest revision a request may be answered from, so a
   * client that just imported revision N is never answered from an older
   * one. Default `xcubeRevision`.
   */
  revisionClaim?: string;
  /** A context naming no model: Cube's own data model directory (`disk`, the default), or 403. */
  withoutModel?: 'disk' | 'refuse';
  /**
   * The claim naming the workspace or proposal overlay a request previews,
   * signed into the token by the client for those it allows. Default
   * `xcubeOverlay`.
   */
  overlayClaim?: string;
}

/** How every rollup schema of a model ends (`modelSchema`): what tells its tables from another model's. */
export function modelSchemaSuffix(model: string): string {
  return `_${crypto.createHash('sha256').update(model).digest('hex').slice(0, 12)}`;
}

/**
 * A model's own pre-aggregation schema: `<base>_<model>_<hash>`, the hash of
 * the model id as it is, so two models never share one (`a-b` and `a_b`),
 * within Postgres's 63 bytes.
 */
export function modelSchema(base: string, model: string): string {
  return `${base.slice(0, 29)}_${model.replace(/[^a-z0-9_]/g, '_').slice(0, 20)}${modelSchemaSuffix(model)}`;
}

/**
 * Seconds between the heartbeats of a running query or rollup build. Cube
 * releases one whose instance stopped beating after four missed, so a
 * crashed instance's work is picked up in about 30 s, not Cube's 2 minutes.
 */
export const QUEUE_HEART_BEAT_S = 8;

/** A queue's options, `cube.js`'s own first, with xcube's heartbeat where it sets none. */
function withHeartBeat(queueOptions: unknown) {
  return (dataSource: string) => {
    const options = (typeof queueOptions === 'function' ? queueOptions(dataSource) : queueOptions) || {};
    // Cube reads these synchronously: a promise is passed on, as Cube would take it.
    return typeof options.then === 'function' ? options : { heartBeatInterval: QUEUE_HEART_BEAT_S, ...options };
  };
}

/** `cube.js`'s orchestrator options, with xcube's defaults for both queues. */
export function orchestratorDefaults(options: Record<string, any> | null | undefined): Record<string, any> {
  const given = options || {};
  return {
    ...given,
    queryCacheOptions: { ...given.queryCacheOptions, queueOptions: withHeartBeat(given.queryCacheOptions?.queueOptions) },
    preAggregationsOptions: {
      ...given.preAggregationsOptions,
      queueOptions: withHeartBeat(given.preAggregationsOptions?.queueOptions),
    },
  };
}

/** Cube options xcube sets itself; cube.js must not. */
const OWNED = ['contextToAppId', 'repositoryFactory', 'schemaVersion'] as const;

const GLOBAL_RUNTIME = Symbol.for('xcube.runtime');

/** Which runtime each configuration belongs to, by its `contextToAppId`, whose identity Cube keeps. */
const RUNTIMES = new WeakMap<object, XcubeRuntime>();

/** The process's runtime, started by the xcube entry point when `XCUBE_DATABASE_URL` is set. */
export function globalRuntime(): XcubeRuntime | undefined {
  return (globalThis as any)[GLOBAL_RUNTIME];
}

export function setGlobalRuntime(runtime: XcubeRuntime | undefined) {
  (globalThis as any)[GLOBAL_RUNTIME] = runtime;
}

/** The runtime a Cube options object was configured for, if `config()` made it. */
export function runtimeOf(options: { contextToAppId?: unknown } | undefined): XcubeRuntime | undefined {
  const fn = options?.contextToAppId;
  return typeof fn === 'function' ? RUNTIMES.get(fn) : undefined;
}

/** `config()` bound to a given runtime: for tests, and for several cores in one process. */
export function createConfig(
  runtime: XcubeRuntime,
  options: XcubeConfigOptions = {},
  cube: Record<string, any> = {},
): Record<string, any> {
  for (const key of OWNED) {
    if (cube[key] !== undefined) {
      throw new Error(`xcube.config(): ${key} belongs to xcube; remove it from cube.js`);
    }
  }

  const serving: ServingOptions = {
    modelClaim: options.modelClaim ?? 'xcubeModel',
    revisionClaim: options.revisionClaim ?? 'xcubeRevision',
    withoutModel: options.withoutModel ?? 'disk',
    overlayClaim: options.overlayClaim ?? 'xcubeOverlay',
    // What serves a data source without a connection (`driverFactory` below): cube.js's, whose
    // target xcube can't tell, else Cube's environment's.
    environmentTarget: (dataSource: string) => {
      if (cube.driverFactory) {
        return 'env:cube.js';
      }
      try {
        const opts = { dataSource: assertDataSource(dataSource) };
        const type = getEnv('dbType', opts);
        return type ? environmentTargetOf(type, {
          host: getEnv('dbHost', opts), port: getEnv('dbPort', opts), database: getEnv('dbName', opts), user: getEnv('dbUser', opts),
        }) : undefined;
      } catch {
        return undefined;
      }
    },
  };
  if (serving.withoutModel !== 'disk' && serving.withoutModel !== 'refuse') {
    throw new Error('xcube.config(): withoutModel is \'disk\' or \'refuse\'');
  }
  runtime.configure(serving);

  const schemaPath: string = cube.schemaPath ?? getEnv('schemaPath');
  const disk = new FileRepository(schemaPath);

  const contextToAppId = (context: any) => runtime.resolve(context).appId;
  // The groups policies match: cube.js's, else a verified token's `groups`;
  // never the folder gate's reserved group, which must match nobody.
  const userGroups = cube.contextToGroups;
  const contextToGroups = async (context: any) => {
    const groups = userGroups ? await userGroups(context) : context?.securityContext?.groups;
    return Array.isArray(groups) ? groups.filter((g: unknown) => typeof g === 'string' && g !== GATE_GROUP) : [];
  };
  RUNTIMES.set(contextToAppId, runtime);
  const userRewrite = cube.queryRewrite;
  // Every model has its own pre-aggregation schema, fixed whatever its connections, as a compiled
  // model keeps the schema it was compiled with.
  const preAggregationsSchema = async (context: any) => {
    const configured = typeof cube.preAggregationsSchema === 'function'
      ? await cube.preAggregationsSchema(context)
      : cube.preAggregationsSchema;
    const base = configured
      ?? getEnv('preAggregationsSchema')
      ?? ((cube.devServer ?? getEnv('devMode')) ? 'dev_pre_aggregations' : 'prod_pre_aggregations');
    const model = runtime.modelOfContext(context);
    return model ? modelSchema(base, model) : base;
  };
  // The same for a model's Cube Store SQL runs, which may read only its own (`sql/runner.ts`).
  runtime.setRollupSchema((model) => preAggregationsSchema({ securityContext: { [serving.modelClaim ?? 'xcubeModel']: model } }));

  return {
    ...cube,
    // Cube's own, but for xcube's export lines, printed at `info` (`src/logger.ts`); cube.js's, where it gives one.
    // Cube's events also feed xcube's metrics (`metrics/cube-events.ts`), then log as before.
    logger: observeCubeEvents(
      cube.logger ?? xcubeLogger(!(cube.devServer ?? getEnv('devMode')), getEnv('logLevel') ?? 'info'),
      () => {
        // A model without its own `default` reads Cube's environment's.
        const kinds = runtime.connections.dataSourceKinds();
        if (!kinds.has('default')) {
          kinds.set('default', getEnv('dbType', { dataSource: 'default' }) ?? 'unknown');
        }
        return kinds;
      },
      { models: () => runtime.followedModels(), ofContext: (securityContext) => runtime.modelOfContext({ securityContext }) },
    ),
    contextToAppId,
    contextToGroups,
    repositoryFactory: (context: any) => {
      const served = runtime.resolve(context);
      if (served.kind === 'disk') {
        return disk;
      }
      const files = runtime.filesOf(served);
      return {
        localPath: () => path.join(process.cwd(), schemaPath),
        dataSchemaFiles: async () => files.map(({ path: fileName, content }) => ({ fileName, content })),
        // What the compiled model is, before the folder gate rewrites it: its
        // marks name the dialect of an overlay's data sources.
        xcubeFiles: served.files,
      };
    },
    extendContext: async (req: any) => {
      const extensions = cube.extendContext ? await cube.extendContext(req) : {};
      // Only xcube may pin a context.
      const { xcubePin: _pin, xcubeCandidate: _candidate, ...rest } = extensions || {};
      return { ...rest, ...await runtime.pinFor(req) };
    },
    scheduledRefreshContexts: () => runtime.refreshContexts(cube.scheduledRefreshContexts),
    // DuckDB's with a time series derived from the data (`src/model/dialects.ts`).
    dialectFactory: dialectFactory(cube.dialectFactory),
    // A model with connections has data sources of its own: its own
    // orchestrator (drivers, queues, caches). Every model has its own
    // pre-aggregation schema, fixed whatever its connections, as a compiled
    // model keeps the schema it was compiled with.
    // A preview of an overlay that brings data sources gets its own, per version
    // of the overlay: Cube keys cached results by their SQL alone, and the
    // overlay's data sources share the published ones' names.
    contextToOrchestratorId: async (context: any) => {
      const base = cube.contextToOrchestratorId ? await cube.contextToOrchestratorId(context) : 'STANDALONE';
      const model = runtime.modelOfContext(context);
      const overlay = model ? runtime.overlayConnectionsOf(context) : undefined;
      // Drivers are of the identities a request's compile is of (`epochOfContext`): a
      // changed target is another epoch, never a driver swapped under a compile of the old.
      const epoch = model ? runtime.epochOfContext(context) : undefined;
      const suffix = epoch === undefined ? '' : `_${epoch}`;
      if (overlay) {
        // Model ids have no capitals: `_O_` can't be part of one, so no model's id is an overlay's.
        const id = `${base}_${model}_O_${overlay.id}_${overlay.version}${suffix}`;
        runtime.noteOverlayOrchestrator(`${overlay.key}/${epoch ?? '-'}`, id);
        return id;
      }
      if (!model || !(await runtime.connections.of(model)).size) {
        return base;
      }
      const id = `${base}_${model}${suffix}`;
      runtime.noteEpochOrchestrator(model, epoch ?? '-', id);
      return id;
    },
    preAggregationsSchema,
    // A model's connection names its driver type; any other data source is
    // cube.js's, or Cube's from its environment. Only `{ type }`: xcube hands
    // Cube the driver itself (XcubeServerCore.resolveDriver).
    driverFactory: async (context: any) => {
      const model = runtime.modelOfContext(context);
      const dataSource = context?.dataSource ?? 'default';
      // One a preview's overlay brings. Never refused here: Cube asks this for
      // a compiled model's dialect with the context that compiled it, which
      // may be a preview's long gone (a compiled model's own marks come first,
      // XcubeServerCore.createCompilerApi); the driver itself is refused.
      const overlay = model ? runtime.overlayConnectionsOf(context, { strict: false }) : undefined;
      const brought = overlay?.connections.get(dataSource);
      if (brought && isDriverType(brought.driver)) {
        return { type: DRIVERS[brought.driver].cubeType };
      }
      const connections = model ? await runtime.connections.of(model) : undefined;
      const type = connections ? await runtime.connections.typeOf(model!, dataSource) : undefined;
      if (type) {
        return { type };
      }
      if ((connections?.size || overlay) && dataSource !== 'default') {
        // A model with connections reads its own data sources: only its default may be Cube's.
        throw new Error(`Data source "${dataSource}" of model "${model}" has no connection`);
      }
      if (cube.driverFactory) {
        return cube.driverFactory(context);
      }
      const envType = getEnv('dbType', { dataSource: assertDataSource(dataSource), preAggregations: context?.preAggregations });
      if (!envType) {
        throw new Error(model
          ? `Data source "${dataSource}" of model "${model}" has no connection, and Cube's environment names none`
          : `Data source "${dataSource}" has no CUBEJS_DB_TYPE`);
      }
      return { type: envType };
    },
    allowNodeRequire: cube.allowNodeRequire ?? false,
    // xcube retires compiled models itself; Cube's cache must not evict them first.
    compilerCacheSize: cube.compilerCacheSize ?? 2000,
    orchestratorOptions: async (context: any) => {
      const given = orchestratorDefaults(
        typeof cube.orchestratorOptions === 'function' ? await cube.orchestratorOptions(context) : cube.orchestratorOptions,
      );
      // An overlay's previews read the published rollups of what it doesn't
      // reach, from the model's schema, and never build any there.
      return runtime.modelOfContext(context) && runtime.overlayConnectionsOf(context)
        ? { ...given, preAggregationsOptions: { ...given.preAggregationsOptions, externalRefresh: true } }
        : given;
    },
    // The SQL API's contexts obey the rules HS256 tokens do: no role, and no model that has keys.
    ...(cube.checkSqlAuth ? {
      checkSqlAuth: async (req: any, user: string | null, password: string | null) => {
        const result = await cube.checkSqlAuth(req, user, password);
        return { ...result, securityContext: runtime.unverified(result?.securityContext) };
      },
    } : {}),
    ...(userRewrite ? {
      queryRewrite: async (query: any, context: any) => {
        const rewritten = await userRewrite(query, context);
        runtime.checkRewritten(rewritten, context);
        return rewritten;
      },
    } : {}),
  };
}

/**
 * Cube options that serve models from xcube, composed with the rest of a
 * cube.js:
 *
 * ```js
 * module.exports = require('xcube').config({ modelClaim: 'wechartModel' }, {
 *   contextToGroups: …, contextToApiScopes: …,
 * });
 * ```
 */
export function config(options: XcubeConfigOptions = {}, cube: Record<string, any> = {}): Record<string, any> {
  const runtime = globalRuntime();
  if (!runtime) {
    throw new Error(
      'require(\'xcube\').config() needs the xcube server, started with XCUBE_DATABASE_URL set'
    );
  }
  return createConfig(runtime, options, cube);
}
