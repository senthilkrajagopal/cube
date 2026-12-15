/**
 * HTTP metrics (wechart's X2), for every route on Cube's API port: Cube's
 * (`/cubejs-api/v1/load`, `/sql`, `/meta`, …) and xcube's admin and
 * introspection routes. `route` is the route's template as Express matched
 * it (`/cubejs-api/v1/semantic/models/:model/connections/:name/sql`), never
 * the URL: a request no route took is `unmatched`. `model` is the model the
 * path names, else the model the request's token names (`none` without).
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { modelLabel } from './cube-events';
import { counter, gauge, histogram } from './registry';

/** The model an admin route's path names. */
const MODEL_PATH = /\/v1\/semantic\/models\/([^/?]+)/;

export function httpMetrics(options: {
  models: () => Iterable<string>;
  /** The model a request's verified context names, once Cube's check has set it. */
  ofRequest: (req: any) => string | undefined;
}): RequestHandler {
  const requests = counter('xcube_http_requests_total', 'HTTP requests answered on Cube\'s API port', ['model', 'route', 'method', 'status_class']);
  const duration = histogram('xcube_http_request_duration_seconds', 'How long an HTTP request took to answer', ['model', 'route', 'method', 'status_class']);
  const inFlight = gauge('xcube_http_requests_in_flight', 'HTTP requests being answered now');

  return (req: Request, res: Response, next: NextFunction) => {
    const started = process.hrtime.bigint();
    inFlight.inc();
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      inFlight.dec();
      const route = req.route?.path ? `${req.baseUrl ?? ''}${req.route.path}` : 'unmatched';
      const named = MODEL_PATH.exec(req.originalUrl ?? '')?.[1];
      let model: string;
      try {
        model = modelLabel(named !== undefined ? decodeURIComponent(named) : options.ofRequest(req), options.models());
      } catch {
        model = 'none';
      }
      const labels = {
        model, route, method: req.method, status_class: `${Math.floor(res.statusCode / 100)}xx`,
      };
      requests.inc(labels);
      duration.observe(labels, Number(process.hrtime.bigint() - started) / 1e9);
    };
    res.once('finish', finish);
    // A client gone before the answer: counted as what was answered so far.
    res.once('close', finish);
    next();
  };
}
