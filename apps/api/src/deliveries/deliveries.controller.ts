import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import type { DeliveryAttempt, DeliveryStatus } from "@hookline/db";
import { CurrentProject, type AuthenticatedProject } from "../auth/authenticated-project";
import { DeliveriesService, type DeliverySummary } from "./deliveries.service";
import { DeliveryQueryError, parseDeliveryListQuery } from "./delivery-input";
import { webhookBody } from "./webhook-body";

export interface ReplayedDeliveryResponse {
  id: string;
  eventId: string;
  endpointId: string;
  status: DeliveryStatus;
  attemptCount: number;
}

export interface DeliverySummaryResponse {
  id: string;
  eventId: string;
  eventType: string;
  endpointId: string;
  status: DeliveryStatus;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AttemptResponse {
  attemptNumber: number;
  /** Null when no response arrived (network error or timeout). */
  statusCode: number | null;
  durationMs: number;
  /** The first 4 KB of the response body, as the worker stored it. */
  responseBody: string | null;
  error: string | null;
  attemptedAt: string;
}

export interface DeliveryDetailResponse extends DeliverySummaryResponse {
  /** The endpoint's URL now; it may have been changed since the attempts. */
  endpointUrl: string;
  /** The JSON body POSTed on every attempt (only the signature headers vary). */
  requestBody: string;
  attempts: AttemptResponse[];
}

function toSummary({ delivery, eventType }: DeliverySummary): DeliverySummaryResponse {
  return {
    id: delivery.id,
    eventId: delivery.eventId,
    eventType,
    endpointId: delivery.endpointId,
    status: delivery.status,
    attemptCount: delivery.attemptCount,
    createdAt: delivery.createdAt.toISOString(),
    updatedAt: delivery.updatedAt.toISOString(),
  };
}

function toAttempt(attempt: DeliveryAttempt): AttemptResponse {
  return {
    attemptNumber: attempt.attemptNumber,
    statusCode: attempt.statusCode,
    durationMs: attempt.durationMs,
    responseBody: attempt.responseBody,
    error: attempt.error,
    attemptedAt: attempt.attemptedAt.toISOString(),
  };
}

@Controller("v1/deliveries")
export class DeliveriesController {
  constructor(private readonly deliveries: DeliveriesService) {}

  /**
   * An endpoint's deliveries, newest first: `?endpointId=` (required),
   * optional `status` and `limit` (default 25, at most 100). 404 when the
   * endpoint is not in the caller's project.
   */
  @Get()
  async list(
    @CurrentProject() auth: AuthenticatedProject,
    @Query() query: Record<string, unknown>,
  ): Promise<{ data: DeliverySummaryResponse[] }> {
    let parsed;
    try {
      parsed = parseDeliveryListQuery(query);
    } catch (error) {
      if (error instanceof DeliveryQueryError) {
        throw new BadRequestException({
          statusCode: 400,
          error: "Bad Request",
          message: error.problems,
        });
      }
      throw error;
    }
    const rows = await this.deliveries.listForEndpoint(auth.projectId, parsed);
    if (!rows) throw new NotFoundException("Endpoint not found");
    return { data: rows.map(toSummary) };
  }

  /** One delivery with the request body and every attempt, oldest first. */
  @Get(":id")
  async get(
    @CurrentProject() auth: AuthenticatedProject,
    @Param("id", new ParseUUIDPipe({ version: "4" })) id: string,
  ): Promise<DeliveryDetailResponse> {
    const found = await this.deliveries.detail(auth.projectId, id);
    if (!found) throw new NotFoundException("Delivery not found");
    return {
      ...toSummary({ delivery: found.delivery, eventType: found.event.type }),
      endpointUrl: found.endpointUrl,
      requestBody: webhookBody(found.event),
      attempts: found.attempts.map(toAttempt),
    };
  }

  /**
   * 202 like event ingestion: the delivery is queued, not yet sent. 404 for a
   * delivery of another project; 409 when it is not failed or dead, or its
   * endpoint is disabled.
   */
  @Post(":id/replay")
  @HttpCode(202)
  async replay(
    @CurrentProject() auth: AuthenticatedProject,
    @Param("id", new ParseUUIDPipe({ version: "4" })) id: string,
  ): Promise<ReplayedDeliveryResponse> {
    const result = await this.deliveries.replay(auth.projectId, id);
    if (result.outcome === "not_found") throw new NotFoundException("Delivery not found");
    if (result.outcome === "not_replayable") throw new ConflictException(result.reason);
    const { delivery } = result;
    return {
      id: delivery.id,
      eventId: delivery.eventId,
      endpointId: delivery.endpointId,
      status: delivery.status,
      attemptCount: delivery.attemptCount,
    };
  }
}
