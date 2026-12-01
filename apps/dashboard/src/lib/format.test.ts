import { describeWindow, formatSuccessRate, rateTone } from "./format";

describe("formatSuccessRate", () => {
  it.each([
    [1, "100.0%"],
    [0, "0.0%"],
    [0.6, "60.0%"],
    [3 / 7, "42.8%"],
    [0.987, "98.7%"],
    [9_999 / 10_000, "99.9%"],
    [999_999 / 1_000_000, "99.9%"],
  ])("formats %d as %s", (rate, text) => {
    expect(formatSuccessRate(rate)).toBe(text);
  });

  it("shows a dash when nothing has finished", () => {
    expect(formatSuccessRate(null)).toBe("—");
  });
});

describe("rateTone", () => {
  it.each([
    [null, "none"],
    [1, "good"],
    [0.99, "good"],
    [0.9899, "warning"],
    [0.9, "warning"],
    [0.8999, "bad"],
    [0, "bad"],
  ] as const)("puts %s in %s", (rate, tone) => {
    expect(rateTone(rate)).toBe(tone);
  });
});

describe("describeWindow", () => {
  it.each([
    [1, "hour"],
    [6, "6 hours"],
    [24, "24 hours"],
    [36, "36 hours"],
    [48, "2 days"],
    [168, "7 days"],
    [720, "30 days"],
  ])("describes %d hours as %s", (hours, text) => {
    expect(describeWindow(hours)).toBe(text);
  });
});
