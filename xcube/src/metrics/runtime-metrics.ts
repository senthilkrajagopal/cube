/**
 * The metrics read from xcube's runtime at each scrape (wechart's X5, X7):
 * the compiled revisions it holds, and each live connection's pool.
 */
import type { XcubeRuntime } from '../runtime/runtime';
import { modelLabel } from './cube-events';
import { gauge } from './registry';

export function registerRuntimeMetrics(runtime: XcubeRuntime) {
  gauge('xcube_compiled_models', 'Compiled revisions this process holds: served, in their grace period, and overlays\'', [], function collect() {
    this.set(runtime.compiledCount);
  });
  gauge('xcube_driver_pool_connections', 'Connections of each live data source\'s pool: in use (active), idle, and acquires waiting (pending)', ['model', 'datasource', 'state'], function collect() {
    this.reset();
    const models = runtime.followedModels();
    for (const [key, state] of runtime.connections.poolStates()) {
      const [model, datasource] = key.split('/');
      const labels = { model: modelLabel(model, models), datasource };
      this.set({ ...labels, state: 'active' }, state.active);
      this.set({ ...labels, state: 'idle' }, state.idle);
      this.set({ ...labels, state: 'pending' }, state.pending);
    }
  });
}
