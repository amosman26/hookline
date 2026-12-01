import {
  DEFAULT_ROTATION_OVERLAP_SECONDS,
  DEFAULT_STATS_WINDOW_HOURS,
  EndpointInputError,
  generateEndpointSecret,
  MAX_ROTATION_OVERLAP_SECONDS,
  parseCreateEndpoint,
  parseRotateSecret,
  parseStatsWindow,
  parseUpdateEndpoint,
} from "./endpoint-input";

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof EndpointInputError) return error.problems;
    throw error;
  }
  throw new Error("expected an EndpointInputError");
}

describe("generateEndpointSecret", () => {
  it("issues whsec_ secrets with 256 bits of randomness", () => {
    const secret = generateEndpointSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(generateEndpointSecret()).not.toBe(secret);
  });
});

describe("parseCreateEndpoint", () => {
  it("accepts a minimal body and fills in defaults", () => {
    expect(
      parseCreateEndpoint({ url: "https://example.com/hooks", eventTypes: ["invoice.paid"] }),
    ).toEqual({
      url: "https://example.com/hooks",
      description: null,
      eventTypes: ["invoice.paid"],
      enabled: true,
    });
  });

  it("sorts and de-duplicates event types and trims the description", () => {
    const input = parseCreateEndpoint({
      url: "http://localhost:4000/in",
      description: "  staging receiver ",
      eventTypes: ["user:created", "invoice.paid", "user:created"],
      enabled: false,
    });
    expect(input).toMatchObject({
      description: "staging receiver",
      eventTypes: ["invoice.paid", "user:created"],
      enabled: false,
    });
  });

  it("stores a blank description as null", () => {
    const input = parseCreateEndpoint({
      url: "https://example.com",
      description: "   ",
      eventTypes: ["a"],
    });
    expect(input.description).toBeNull();
  });

  it.each([
    ["not a URL", "url must be an absolute URL"],
    ["/relative", "url must be an absolute URL"],
    ["ftp://example.com/x", "url must use http or https"],
    ["https://user:pass@example.com/x", "url must not contain credentials"],
    [`https://example.com/${"a".repeat(2048)}`, "url must be at most 2048 characters"],
    ["", "url must be a non-empty string"],
    [42, "url must be a non-empty string"],
  ])("rejects url %p", (url, problem) => {
    expect(problemsOf(() => parseCreateEndpoint({ url, eventTypes: ["a"] }))).toEqual([problem]);
  });

  it.each([[[]], ["invoice.paid"], [[""]], [["has space"]], [[".leading-dot"]], [[1]]])(
    "rejects eventTypes %p",
    (eventTypes) => {
      const problems = problemsOf(() =>
        parseCreateEndpoint({ url: "https://example.com", eventTypes }),
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^eventTypes/);
    },
  );

  it("rejects more than 50 distinct event types", () => {
    const eventTypes = Array.from({ length: 51 }, (_, i) => `type.${i}`);
    expect(
      problemsOf(() => parseCreateEndpoint({ url: "https://example.com", eventTypes })),
    ).toEqual(["eventTypes must have at most 50 entries"]);
  });

  it("reports every problem at once, including unknown fields", () => {
    const problems = problemsOf(() =>
      parseCreateEndpoint({ url: "nope", enabled: "yes", secret: "mine" }),
    );
    expect(problems).toEqual([
      "secret is not a known field",
      "url must be an absolute URL",
      "eventTypes must be a non-empty array",
      "enabled must be a boolean",
    ]);
  });

  it.each([null, [], "body"])("rejects a non-object body %p", (body) => {
    expect(problemsOf(() => parseCreateEndpoint(body))).toEqual(["body must be a JSON object"]);
  });
});

describe("parseUpdateEndpoint", () => {
  it("returns only the fields that were sent", () => {
    expect(parseUpdateEndpoint({ enabled: false })).toEqual({ enabled: false });
    expect(parseUpdateEndpoint({ description: null })).toEqual({ description: null });
  });

  it("rejects an empty update", () => {
    expect(problemsOf(() => parseUpdateEndpoint({}))).toEqual([
      "body must change at least one field",
    ]);
  });

  it("validates fields the same way as create", () => {
    expect(problemsOf(() => parseUpdateEndpoint({ url: "ftp://x", eventTypes: [] }))).toEqual([
      "url must use http or https",
      "eventTypes must be a non-empty array",
    ]);
  });
});

describe("parseRotateSecret", () => {
  it.each([undefined, null, {}])("defaults the overlap to 24 hours for %p", (body) => {
    expect(parseRotateSecret(body)).toEqual({ overlapSeconds: DEFAULT_ROTATION_OVERLAP_SECONDS });
    expect(DEFAULT_ROTATION_OVERLAP_SECONDS).toBe(86_400);
  });

  it.each([0, 1, 3600, MAX_ROTATION_OVERLAP_SECONDS])("accepts an overlap of %p", (seconds) => {
    expect(parseRotateSecret({ overlapSeconds: seconds })).toEqual({ overlapSeconds: seconds });
  });

  it.each([-1, 1.5, "3600", MAX_ROTATION_OVERLAP_SECONDS + 1, Number.NaN])(
    "rejects an overlap of %p",
    (overlapSeconds) => {
      expect(problemsOf(() => parseRotateSecret({ overlapSeconds }))).toEqual([
        "overlapSeconds must be an integer from 0 to 604800 (7 days)",
      ]);
    },
  );

  it("rejects unknown fields and non-object bodies", () => {
    expect(problemsOf(() => parseRotateSecret({ secret: "whsec_mine" }))).toEqual([
      "secret is not a known field",
    ]);
    expect(problemsOf(() => parseRotateSecret([]))).toEqual(["body must be a JSON object"]);
  });
});

describe("parseStatsWindow", () => {
  it("defaults to 24 hours", () => {
    expect(parseStatsWindow(undefined)).toBe(DEFAULT_STATS_WINDOW_HOURS);
    expect(DEFAULT_STATS_WINDOW_HOURS).toBe(24);
  });

  it.each([
    ["1", 1],
    ["24", 24],
    ["168", 168],
    ["720", 720],
    ["0720", 720],
  ])("accepts %s", (value, hours) => {
    expect(parseStatsWindow(value)).toBe(hours);
  });

  it.each([["0"], ["721"], ["-1"], ["1.5"], ["1e2"], [" 24"], [""], ["abc"], ["99999"]])(
    "refuses %j",
    (value) => {
      expect(problemsOf(() => parseStatsWindow(value))).toEqual([
        "windowHours must be a whole number from 1 to 720 (30 days)",
      ]);
    },
  );

  it("refuses a repeated parameter", () => {
    expect(problemsOf(() => parseStatsWindow(["24", "48"]))).toHaveLength(1);
  });
});
