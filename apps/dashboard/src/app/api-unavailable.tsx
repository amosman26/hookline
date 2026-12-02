/** The amber panel shown when the API can't be reached or answers oddly. */
export function ApiUnavailable({ what, reason }: { what: string; reason: string }) {
  return (
    <section className="rounded-lg border border-amber-300 bg-amber-50 p-6">
      <h1 className="text-lg font-semibold">The Hookline API isn&apos;t responding</h1>
      <p className="mt-2 text-sm text-slate-700">
        The dashboard couldn&apos;t load {what} ({reason}). Check the API is running and refresh the
        page.
      </p>
    </section>
  );
}
