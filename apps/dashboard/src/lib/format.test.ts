import {
  describeAttempt,
  describeWindow,
  formatDuration,
  formatSuccessRate,
  formatTimestamp,
  prettyBody,
  rateTone,
} from "./format";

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

describe("formatDuration", () => {
  it.each([
    [0, "0 ms"],
    [41, "41 ms"],
    [999, "999 ms"],
    [1_000, "1.0 s"],
    [1_299, "1.2 s"],
    [10_000, "10.0 s"],
    [59_999, "59.9 s"],
    [60_000, "1 min"],
    [123_000, "2 min 3 s"],
    [3_599_999, "59 min 59 s"],
    [3_600_000, "1 h"],
    [3_840_000, "1 h 4 min"],
    [6 * 3_600_000, "6 h"],
  ])("%d ms reads %s", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe("formatTimestamp", () => {
  it("shows the time in UTC whatever the server's zone", () => {
    expect(formatTimestamp("2026-12-02T18:00:05.123Z")).toBe("2 Dec 2026, 18:00:05 UTC");
    expect(formatTimestamp("2026-01-09T03:04:00+04:00")).toBe("8 Jan 2026, 23:04:00 UTC");
  });
});

describe("prettyBody", () => {
  it("indents JSON objects and arrays", () => {
    expect(prettyBody('{"a":1,"b":[true]}')).toBe('{\n  "a": 1,\n  "b": [\n    true\n  ]\n}');
    expect(prettyBody("[1]")).toBe("[\n  1\n]");
  });

  it("leaves everything else as it was sent", () => {
    for (const body of ["ok", "", '"quoted"', "42", "<html></html>", '{"cut off":']) {
      expect(prettyBody(body)).toBe(body);
    }
  });
});

describe("describeAttempt", () => {
  it("labels attempts by status code and tones them by what happens next", () => {
    expect(describeAttempt(200)).toEqual({ label: "HTTP 200", tone: "good" });
    expect(describeAttempt(204)).toEqual({ label: "HTTP 204", tone: "good" });
    expect(describeAttempt(null)).toEqual({ label: "No response", tone: "warning" });
    for (const code of [408, 429, 500, 503]) expect(describeAttempt(code).tone).toBe("warning");
    for (const code of [301, 400, 404, 410]) expect(describeAttempt(code).tone).toBe("bad");
  });
});
