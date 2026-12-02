import { deliveryStatus, type DeliveryStatus } from "@hookline/db";

export const DEFAULT_DELIVERY_LIMIT = 25;
export const MAX_DELIVERY_LIMIT = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES: readonly string[] = deliveryStatus.enumValues;

export interface DeliveryListQuery {
  endpointId: string;
  status: DeliveryStatus | null;
  limit: number;
}

/** Thrown for query parameters that do not describe a valid delivery list. */
export class DeliveryQueryError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
    this.name = "DeliveryQueryError";
  }
}

/**
 * Reads `GET /v1/deliveries` query parameters. `endpointId` is required, so
 * every list is served by the (endpoint_id, created_at desc) index rather
 * than a scan of the project's deliveries.
 */
export function parseDeliveryListQuery(query: Record<string, unknown>): DeliveryListQuery {
  const problems: string[] = [];
  const known = new Set(["endpointId", "status", "limit"]);
  for (const name of Object.keys(query)) {
    if (!known.has(name)) problems.push(`${name} is not a known query parameter`);
  }

  const { endpointId, status, limit } = query;
  if (typeof endpointId !== "string" || !UUID_PATTERN.test(endpointId)) {
    problems.push("endpointId is required and must be an endpoint id (UUID)");
  }
  if (status !== undefined && (typeof status !== "string" || !STATUSES.includes(status))) {
    problems.push(`status must be one of ${STATUSES.join(", ")}`);
  }
  let count = DEFAULT_DELIVERY_LIMIT;
  if (limit !== undefined) {
    count = typeof limit === "string" && /^\d{1,3}$/.test(limit) ? Number(limit) : NaN;
    if (!(count >= 1 && count <= MAX_DELIVERY_LIMIT)) {
      problems.push(`limit must be a whole number from 1 to ${MAX_DELIVERY_LIMIT}`);
    }
  }

  if (problems.length > 0) throw new DeliveryQueryError(problems);
  return {
    endpointId: (endpointId as string).toLowerCase(),
    status: (status as DeliveryStatus | undefined) ?? null,
    limit: count,
  };
}
