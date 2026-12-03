import { canReplay, REPLAY_ERRORS, replayedPath, replayOutcome } from "./replay";

describe("canReplay", () => {
  it("offers replay for failed and dead deliveries only", () => {
    expect(canReplay("failed")).toBe(true);
    expect(canReplay("dead")).toBe(true);
    expect(canReplay("pending")).toBe(false);
    expect(canReplay("succeeded")).toBe(false);
  });
});

describe("replayOutcome", () => {
  it("reports a queued replay with the delivery the API confirmed", () => {
    expect(
      replayOutcome({ status: "ok", delivery: { id: "d1", status: "pending", attemptCount: 12 } }),
    ).toEqual({ outcome: "queued", deliveryId: "d1" });
  });

  it("shows the API's reason for a refused replay", () => {
    expect(
      replayOutcome({ status: "conflict", reason: "endpoint is disabled; enable it first" }),
    ).toEqual({
      outcome: "error",
      message: "Can't replay: endpoint is disabled; enable it first.",
    });
  });

  it("explains a missing delivery and an unreachable API", () => {
    expect(replayOutcome({ status: "not_found" })).toEqual({
      outcome: "error",
      message: REPLAY_ERRORS.notFound,
    });
    expect(replayOutcome({ status: "unavailable", reason: "timeout" })).toEqual({
      outcome: "error",
      message: REPLAY_ERRORS.unavailable,
    });
  });

  it("signs the user out when the key stops working", () => {
    expect(replayOutcome({ status: "unauthorized" })).toEqual({ outcome: "signed_out" });
  });
});

describe("replayedPath", () => {
  it("points back at the delivery with the confirmation flag", () => {
    expect(replayedPath("d1")).toBe("/deliveries/d1?replayed=1");
  });
});
