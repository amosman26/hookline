"use client";

import { useActionState } from "react";
import type { ReplayState } from "@/lib/replay";
import { replay } from "../../actions";

const initialState: ReplayState = { outcome: "idle" };

/** Queues a failed or dead delivery again; on success the action redirects. */
export function ReplayButton({ deliveryId }: { deliveryId: string }) {
  const [state, formAction, pending] = useActionState(replay, initialState);
  return (
    <form action={formAction} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="deliveryId" value={deliveryId} />
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-60"
      >
        {pending ? "Replaying…" : "Replay delivery"}
      </button>
      <p role="status" aria-live="polite" className="text-sm text-red-700">
        {state.outcome === "error" && state.message}
      </p>
    </form>
  );
}
