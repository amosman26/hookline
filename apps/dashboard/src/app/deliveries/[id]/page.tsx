import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { apiBaseUrl } from "@/lib/config";
import { formatTimestamp } from "@/lib/format";
import { fetchDeliveryDetail } from "@/lib/hookline-api";
import { canReplay, REPLAYED_PARAM } from "@/lib/replay";
import { readSessionKey } from "@/lib/session";
import { ApiUnavailable } from "../../api-unavailable";
import { StatusBadge } from "../../status-badge";
import { AttemptTimeline, BodyBlock } from "./attempt-timeline";
import { ReplayButton } from "./replay-button";

export const metadata: Metadata = { title: "Delivery" };

export default async function DeliveryPage({
  params,
  searchParams,
}: PageProps<"/deliveries/[id]">) {
  const key = await readSessionKey();
  if (!key) redirect("/sign-in");

  const { id } = await params;
  const loaded = await fetchDeliveryDetail(key, id, { baseUrl: apiBaseUrl() });
  if (loaded.status === "unauthorized") redirect("/sign-in?expired=1");
  if (loaded.status === "not_found") notFound();
  if (loaded.status === "unavailable") {
    return <ApiUnavailable what="this delivery" reason={loaded.reason} />;
  }

  const { delivery } = loaded;
  const justReplayed = (await searchParams)[REPLAYED_PARAM] === "1";
  return (
    <section className="space-y-6">
      {justReplayed && (
        <p
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          Replay queued. The worker sends the event again as a new chain of attempts; refresh to see
          them.
        </p>
      )}
      <div>
        <Link
          href={`/endpoints/${delivery.endpointId}`}
          className="text-sm break-all text-slate-500 hover:text-slate-900"
        >
          ← {delivery.endpointUrl}
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-xl font-semibold break-all">{delivery.eventType}</h1>
          <StatusBadge status={delivery.status} />
        </div>
      </div>

      <dl className="grid gap-4 rounded-lg border border-slate-200 bg-white p-6 sm:grid-cols-2">
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate-500">Delivery ID</dt>
          <dd className="mt-1 font-mono text-sm break-all">{delivery.id}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate-500">
            Event ID (<code>Hookline-Id</code>)
          </dt>
          <dd className="mt-1 font-mono text-sm break-all">{delivery.eventId}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate-500">Created</dt>
          <dd className="mt-1 text-sm">
            <time dateTime={delivery.createdAt}>{formatTimestamp(delivery.createdAt)}</time>
          </dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate-500">Last updated</dt>
          <dd className="mt-1 text-sm">
            <time dateTime={delivery.updatedAt}>{formatTimestamp(delivery.updatedAt)}</time>
          </dd>
        </div>
      </dl>

      <section aria-labelledby="request-heading" className="space-y-2">
        <h2 id="request-heading" className="text-lg font-semibold tracking-tight">
          Request body
        </h2>
        <p className="text-sm text-slate-500">
          Sent unchanged on every attempt; only the <code>Hookline-Timestamp</code> and{" "}
          <code>Hookline-Signature</code> headers differ.
        </p>
        <BodyBlock body={delivery.requestBody} label="Request body" />
      </section>

      <section aria-labelledby="attempts-heading" className="space-y-2">
        <h2 id="attempts-heading" className="text-lg font-semibold tracking-tight">
          Attempts
        </h2>
        <AttemptTimeline attempts={delivery.attempts} status={delivery.status} />
      </section>

      {canReplay(delivery.status) && (
        <section
          aria-labelledby="replay-heading"
          className="space-y-3 rounded-lg border border-slate-200 bg-white p-6"
        >
          <h2 id="replay-heading" className="text-lg font-semibold tracking-tight">
            Replay
          </h2>
          <p className="text-sm text-slate-600">
            Sends the same event to this endpoint again with the same <code>Hookline-Id</code>, as a
            new chain of up to 12 attempts. Earlier attempts stay in the timeline.
          </p>
          <ReplayButton deliveryId={delivery.id} />
        </section>
      )}
    </section>
  );
}
