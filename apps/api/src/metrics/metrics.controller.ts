import { Controller, Get, Header, Headers, Res, UnauthorizedException } from "@nestjs/common";
import type { Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { Public } from "../auth/public.decorator";
import { metricsToken } from "./metrics-config";
import { MetricsService } from "./metrics.service";

/**
 * Prometheus scrape target. Outside /v1 because it's for operators, not API
 * clients, and project API keys don't apply: the numbers cover every project.
 */
@Public()
@Controller("metrics")
export class MetricsController {
  private readonly token = metricsToken();

  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async scrape(
    @Headers("authorization") authorization: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    if (this.token !== null && !bearerMatches(authorization, this.token)) {
      throw new UnauthorizedException("A valid metrics token is required");
    }
    res.setHeader("Content-Type", this.metrics.contentType);
    return this.metrics.render();
  }
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer (.+)$/.exec(header ?? "");
  if (!match?.[1]) return false;
  // Hash both sides so the comparison is constant-time whatever the lengths.
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(match[1]), digest(token));
}
