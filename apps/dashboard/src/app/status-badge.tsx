import type { DeliveryStatus } from "@/lib/hookline-api";

const STATUS_CLASSES: Record<DeliveryStatus, string> = {
  pending: "bg-slate-100 text-slate-700",
  succeeded: "bg-emerald-50 text-emerald-800",
  failed: "bg-red-50 text-red-800",
  dead: "bg-red-100 text-red-900",
};

const STATUS_LABELS: Record<DeliveryStatus, string> = {
  pending: "Pending",
  succeeded: "Succeeded",
  failed: "Failed",
  dead: "Dead",
};

export function StatusBadge({ status }: { status: DeliveryStatus }) {
  return (
    <span
      className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${STATUS_CLASSES[status]}`}
    >
      {STATUS_LABELS[status]}
    </span>
  );
}
