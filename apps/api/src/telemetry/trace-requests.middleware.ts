import { Injectable, type NestMiddleware } from "@nestjs/common";
import {
  contextFromCarrier,
  runInContext,
  SpanKind,
  SpanStatusCode,
  startSpan,
} from "@hookline/telemetry";
import type { NextFunction, Request, Response } from "express";

/**
 * One SERVER span per HTTP request, named `METHOD /route/:param` once the
 * route is known. It runs before the guards, so refused requests (401, 429)
 * are traced too.
 *
 * A W3C `traceparent` sent by the caller becomes the parent: a producer that
 * traces its own work sees Hookline's ingestion and the deliveries it caused
 * in the same trace.
 */
@Injectable()
export class TraceRequestsMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const { span, context } = startSpan(req.method, {
      kind: SpanKind.SERVER,
      parent: contextFromCarrier(req.headers),
      // Path only: a query string could carry something that shouldn't leave.
      // req.path is relative to the middleware's mount point; originalUrl isn't.
      attributes: { "http.request.method": req.method, "url.path": pathOf(req.originalUrl) },
    });

    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      // Express sets req.route when a handler matched; it's the template
      // (/v1/deliveries/:id), so ids don't explode the number of span names.
      const route = (req.route as { path?: unknown } | undefined)?.path;
      if (typeof route === "string") {
        span.updateName(`${req.method} ${route}`);
        span.setAttribute("http.route", route);
      }
      if (res.writableFinished) {
        span.setAttribute("http.response.status_code", res.statusCode);
        if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      } else {
        // The client went away before the response was sent.
        span.setAttribute("error.type", "aborted");
        span.setStatus({ code: SpanStatusCode.ERROR, message: "connection closed early" });
      }
      span.end();
    };
    res.once("finish", end);
    res.once("close", end);

    runInContext(context, next);
  }
}

function pathOf(url: string): string {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}
