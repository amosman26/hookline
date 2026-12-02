import {
  describeAttempt,
  formatDuration,
  formatTimestamp,
  prettyBody,
  type AttemptTone,
} from "@/lib/format";
import type { Attempt, DeliveryStatus } from "@/lib/hookline-api";

const TONE_CLASSES: Record<AttemptTone, { dot: string; label: string }> = {
  good: { dot: "bg-emerald-500", label: "text-emerald-800" },
  warning: { dot: "bg-amber-500", label: "text-amber-800" },
  bad: { dot: "bg-red-600", label: "text-red-800" },
};

/** A request or response body, indented when it is JSON, scrolling when long. */
export function BodyBlock({ body, label }: { body: string; label: string }) {
  return (
    <pre
      aria-label={label}
      className="max-h-80 overflow-auto rounded-md border border-slate-200 bg-slate-900 p-3 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-slate-100"
    >
      {body === "" ? <span className="text-slate-400">(empty)</span> : prettyBody(body)}
    </pre>
  );
}

export function AttemptTimeline({
  attempts,
  status,
}: {
  attempts: Attempt[];
  status: DeliveryStatus;
}) {
  if (attempts.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-sm text-slate-600">
        {status === "pending"
          ? "No attempts yet. The worker picks the delivery up from the queue."
          : "No attempts were recorded for this delivery."}
      </div>
    );
  }

  return (
    <>
      <p className="text-sm text-slate-500">Oldest first. Response bodies are stored up to 4 KB.</p>
      <ol className="space-y-4 border-l-2 border-slate-200 pl-5">
        {attempts.map((attempt, index) => {
          const { label, tone } = describeAttempt(attempt.statusCode);
          const previous = attempts[index - 1];
          const gap = previous
            ? Date.parse(attempt.attemptedAt) - Date.parse(previous.attemptedAt)
            : null;
          return (
            <li key={attempt.attemptNumber} className="relative">
              <span
                aria-hidden="true"
                className={`absolute top-1.5 -left-[1.6875rem] size-3 rounded-full ring-4 ring-slate-50 ${TONE_CLASSES[tone].dot}`}
              />
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h3 className="font-medium">Attempt {attempt.attemptNumber}</h3>
                  <span className={`font-mono text-sm font-semibold ${TONE_CLASSES[tone].label}`}>
                    {label}
                  </span>
                  <span className="text-sm text-slate-500">
                    took {formatDuration(attempt.durationMs)}
                  </span>
                </div>
                <p className="mt-1 text-sm text-slate-500">
                  <time dateTime={attempt.attemptedAt}>{formatTimestamp(attempt.attemptedAt)}</time>
                  {gap !== null && <> · {formatDuration(gap)} after the previous attempt</>}
                </p>
                {attempt.error && <p className="mt-2 text-sm text-red-800">{attempt.error}</p>}
                {attempt.responseBody !== null && (
                  <div className="mt-3 space-y-1">
                    <p className="text-xs uppercase tracking-wide text-slate-500">Response body</p>
                    <BodyBlock
                      body={attempt.responseBody}
                      label={`Response body of attempt ${attempt.attemptNumber}`}
                    />
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}
