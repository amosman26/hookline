import type { DeliveryStatus, ReplayResult } from "./hookline-api";

/**
 * Only failed and dead deliveries can be replayed (the API answers 409 for the
 * rest). A disabled endpoint is also refused, but the delivery view doesn't
 * know the endpoint's state, so that case is left to the API's reason.
 */
export function canReplay(status: DeliveryStatus): boolean {
  return status === "failed" || status === "dead";
}

/** What the replay form shows. Success isn't a state: the action redirects. */
export type ReplayState = { outcome: "idle" } | { outcome: "error"; message: string };

export type ReplayOutcome =
  ReplayState | { outcome: "queued"; deliveryId: string } | { outcome: "signed_out" };

export const REPLAY_ERRORS = {
  notFound: "This delivery no longer exists.",
  unavailable: "Couldn't reach the Hookline API. Check it's running and try again.",
} as const;

/**
 * What to do once the API answers: `queued` and `signed_out` send the user to
 * another page (the delivery with its confirmation, or sign-in); errors are
 * shown beside the button.
 */
export function replayOutcome(result: ReplayResult): ReplayOutcome {
  switch (result.status) {
    case "ok":
      return { outcome: "queued", deliveryId: result.delivery.id };
    case "conflict":
      return { outcome: "error", message: `Can't replay: ${result.reason}.` };
    case "not_found":
      return { outcome: "error", message: REPLAY_ERRORS.notFound };
    case "unauthorized":
      return { outcome: "signed_out" };
    case "unavailable":
      return { outcome: "error", message: REPLAY_ERRORS.unavailable };
  }
}

/** The query flag the delivery page reads to confirm a replay. */
export const REPLAYED_PARAM = "replayed";

export function replayedPath(deliveryId: string): string {
  return `/deliveries/${deliveryId}?${REPLAYED_PARAM}=1`;
}
