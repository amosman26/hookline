/**
 * The JSON body the worker POSTs for an event. It is the same on every
 * attempt (only the signature headers change), so the API can show it without
 * storing a copy per attempt.
 *
 * This must stay byte for byte the same as webhookBody() in @hookline/worker.
 * The API does not depend on the worker at runtime, so the function is
 * repeated here and test/deliveries.e2e-spec.ts compares the two.
 */
export function webhookBody(event: {
  id: string;
  type: string;
  createdAt: Date;
  payload: unknown;
}): string {
  return JSON.stringify({
    id: event.id,
    type: event.type,
    createdAt: event.createdAt.toISOString(),
    data: event.payload,
  });
}
