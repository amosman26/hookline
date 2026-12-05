import { Injectable, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { MetricsService } from "./metrics.service";

/**
 * Times every request, including ones the guards refuse (401, 429), and
 * records it once the response has been sent. Requests the client abandons
 * before the response finishes aren't recorded: there is no status to label
 * them with, and the trace already marks them.
 */
@Injectable()
export class RecordRequestsMiddleware implements NestMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const started = process.hrtime.bigint();
    res.once("finish", () => {
      // Express sets req.route when a handler matched; it is the template.
      const route = (req.route as { path?: unknown } | undefined)?.path;
      this.metrics.observeRequest({
        method: req.method,
        route: typeof route === "string" ? route : undefined,
        statusCode: res.statusCode,
        durationSeconds: Number(process.hrtime.bigint() - started) / 1e9,
      });
    });
    next();
  }
}
