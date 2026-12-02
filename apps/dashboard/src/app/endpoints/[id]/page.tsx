import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { apiBaseUrl } from "@/lib/config";
import { formatTimestamp } from "@/lib/format";
import { fetchEndpointDeliveries } from "@/lib/hookline-api";
import { readSessionKey } from "@/lib/session";
import { ApiUnavailable } from "../../api-unavailable";
import { StatusBadge } from "../../status-badge";

export const metadata: Metadata = { title: "Endpoint" };

const LIMIT = 50;

export default async function EndpointPage({ params }: PageProps<"/endpoints/[id]">) {
  const key = await readSessionKey();
  if (!key) redirect("/sign-in");

  const { id } = await params;
  const loaded = await fetchEndpointDeliveries(key, id, { baseUrl: apiBaseUrl(), limit: LIMIT });
  if (loaded.status === "unauthorized") redirect("/sign-in?expired=1");
  if (loaded.status === "not_found") notFound();
  if (loaded.status === "unavailable") {
    return <ApiUnavailable what="this endpoint" reason={loaded.reason} />;
  }

  const { endpoint, deliveries } = loaded.result;
  return (
    <section className="space-y-6">
      <div>
        <Link href="/" className="text-sm text-slate-500 hover:text-slate-900">
          ← Endpoints
        </Link>
        <h1 className="mt-1 font-mono text-xl font-semibold break-all">{endpoint.url}</h1>
        {endpoint.description && <p className="mt-1 text-slate-600">{endpoint.description}</p>}
        <p className="mt-1 text-sm text-slate-500">
          {endpoint.enabled ? "Enabled" : "Disabled"} · {endpoint.eventTypes.join(", ")}
        </p>
      </div>

      <section aria-labelledby="deliveries-heading" className="space-y-3">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="deliveries-heading" className="text-lg font-semibold tracking-tight">
            Deliveries
          </h2>
          {deliveries.length === LIMIT && (
            <p className="text-sm text-slate-500">The latest {LIMIT}</p>
          )}
        </div>
        {deliveries.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-sm text-slate-600">
            No deliveries yet. Events of the types this endpoint subscribes to will show up here.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Deliveries to this endpoint, newest first</caption>
              <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Event
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">
                    Attempts
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Created
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {deliveries.map((delivery) => (
                  <tr key={delivery.id}>
                    <td className="min-w-48 px-4 py-3">
                      <Link
                        href={`/deliveries/${delivery.id}`}
                        className="font-mono text-sm text-sky-800 underline-offset-2 hover:underline"
                      >
                        {delivery.eventType}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={delivery.status} />
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{delivery.attemptCount}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-slate-600">
                      <time dateTime={delivery.createdAt}>
                        {formatTimestamp(delivery.createdAt)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}
