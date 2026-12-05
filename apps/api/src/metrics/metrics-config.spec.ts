import { metricsToken } from "./metrics-config";

describe("metricsToken", () => {
  it("is null (open endpoint) when unset or empty", () => {
    expect(metricsToken({})).toBeNull();
    expect(metricsToken({ METRICS_TOKEN: "" })).toBeNull();
  });

  it("returns the token when set", () => {
    expect(metricsToken({ METRICS_TOKEN: "a".repeat(16) })).toBe("a".repeat(16));
  });

  it("refuses tokens that are too short to be secret", () => {
    expect(() => metricsToken({ METRICS_TOKEN: "short" })).toThrow(/at least 16/);
  });

  it("refuses tokens with surrounding spaces, a likely copy-paste slip", () => {
    expect(() => metricsToken({ METRICS_TOKEN: ` ${"a".repeat(16)}` })).toThrow(/spaces/);
  });
});
