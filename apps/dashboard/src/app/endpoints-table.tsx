import Link from "next/link";
import type { EndpointOverview } from "@/lib/hookline-api";
import { describeWindow, formatSuccessRate, rateTone, type RateTone } from "@/lib/format";

const TONE_CLASSES: Record<RateTone, string> = {
  none: "text-slate-400",
  good: "text-emerald-700",
  warning: "text-amber-700",
  bad: "text-red-700",
};

const count = new Intl.NumberFormat("en-GB");

export function EndpointsTable({ overview }: { overview: EndpointOverview }) {
  const { endpoints, windowHours } = overview;
  const period = describeWindow(windowHours);

  if (endpoints.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-sm text-slate-600">
        No endpoints yet. Register one with{" "}
        <code className="font-mono text-slate-900">POST /v1/endpoints</code> and its deliveries will
        show up here.
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">
          Endpoints with delivery counts and success rates for the last {period}
        </caption>
        <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th scope="col" className="px-4 py-3 font-medium">
              Endpoint
            </th>
            <th scope="col" className="px-4 py-3 text-right font-medium">
              Succeeded
            </th>
            <th scope="col" className="px-4 py-3 text-right font-medium">
              Failed
            </th>
            <th scope="col" className="px-4 py-3 text-right font-medium">
              Dead
            </th>
            <th scope="col" className="px-4 py-3 text-right font-medium">
              Pending
            </th>
            <th scope="col" className="px-4 py-3 text-right font-medium">
              Success rate
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {endpoints.map(({ id, url, description, eventTypes, enabled, stats }) => (
            <tr key={id} className="align-top">
              <td className="max-w-md min-w-60 px-4 py-3">
                <div className="flex items-center gap-2">
                  <Link
                    href={`/endpoints/${id}`}
                    className="font-mono text-sm break-all text-sky-800 underline-offset-2 hover:underline"
                  >
                    {url}
                  </Link>
                  {!enabled && (
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600">
                      Disabled
                    </span>
                  )}
                </div>
                {description && <p className="mt-0.5 text-slate-600">{description}</p>}
                <p className="mt-1 text-xs text-slate-500">{eventTypes.join(", ")}</p>
              </td>
              <td className="px-4 py-3 text-right tabular-nums">{count.format(stats.succeeded)}</td>
              <td className="px-4 py-3 text-right tabular-nums">{count.format(stats.failed)}</td>
              <td className="px-4 py-3 text-right tabular-nums">{count.format(stats.dead)}</td>
              <td className="px-4 py-3 text-right tabular-nums">{count.format(stats.pending)}</td>
              <td
                className={`px-4 py-3 text-right font-semibold tabular-nums ${TONE_CLASSES[rateTone(stats.successRate)]}`}
              >
                {formatSuccessRate(stats.successRate)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
