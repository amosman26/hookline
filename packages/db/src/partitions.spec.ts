import { attemptPartitionName, monthStart, parseAttemptPartitionName } from "./partitions";

describe("monthStart", () => {
  it("returns midnight UTC on the first of the month", () => {
    expect(monthStart(new Date("2026-12-06T22:13:00+04:00"))).toEqual(
      new Date("2026-12-01T00:00:00Z"),
    );
  });

  it("uses the UTC month, not the local one", () => {
    // 1 January in Dubai, still 31 December in UTC.
    expect(monthStart(new Date("2027-01-01T02:00:00+04:00"))).toEqual(
      new Date("2026-12-01T00:00:00Z"),
    );
  });

  it("steps across year ends in both directions", () => {
    const date = new Date("2026-12-15T00:00:00Z");
    expect(monthStart(date, 1)).toEqual(new Date("2027-01-01T00:00:00Z"));
    expect(monthStart(date, 14)).toEqual(new Date("2028-02-01T00:00:00Z"));
    expect(monthStart(date, -12)).toEqual(new Date("2025-12-01T00:00:00Z"));
  });
});

describe("attemptPartitionName", () => {
  it("names the UTC month with a zero-padded number", () => {
    expect(attemptPartitionName(new Date("2026-03-31T23:59:59Z"))).toBe(
      "delivery_attempts_y2026m03",
    );
    expect(attemptPartitionName(new Date("2026-11-01T00:00:00Z"))).toBe(
      "delivery_attempts_y2026m11",
    );
  });
});

describe("parseAttemptPartitionName", () => {
  it("reads back the month a partition covers", () => {
    expect(parseAttemptPartitionName("delivery_attempts_y2026m12")).toEqual({
      name: "delivery_attempts_y2026m12",
      from: new Date("2026-12-01T00:00:00Z"),
      to: new Date("2027-01-01T00:00:00Z"),
    });
  });

  it("round-trips with attemptPartitionName", () => {
    for (let month = 0; month < 12; month++) {
      const date = new Date(Date.UTC(2027, month, 10));
      const parsed = parseAttemptPartitionName(attemptPartitionName(date));
      expect(parsed?.from).toEqual(monthStart(date));
    }
  });

  it.each([
    "delivery_attempts_default",
    "delivery_attempts",
    "delivery_attempts_y2026m13",
    "delivery_attempts_y2026m00",
    "delivery_attempts_y26m01",
    "other_y2026m01",
  ])("ignores %s", (name) => {
    expect(parseAttemptPartitionName(name)).toBeNull();
  });
});
