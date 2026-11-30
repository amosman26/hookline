import { keyPrefix, normaliseApiKey } from "./api-key";

const KEY = `hl_live_${"a".repeat(40)}x_-`;

describe("normaliseApiKey", () => {
  it("accepts a well-formed key", () => {
    expect(normaliseApiKey(KEY)).toBe(KEY);
  });

  it("trims whitespace around a pasted key", () => {
    expect(normaliseApiKey(`  ${KEY}\n`)).toBe(KEY);
  });

  it.each([
    ["empty", ""],
    ["wrong prefix", KEY.replace("hl_live_", "hl_test_")],
    ["too short", KEY.slice(0, -1)],
    ["too long", `${KEY}a`],
    ["bad character", `${KEY.slice(0, -1)}=`],
    ["inner space", `${KEY.slice(0, 20)} ${KEY.slice(21)}`],
  ])("rejects %s", (_name, value) => {
    expect(normaliseApiKey(value)).toBeNull();
  });

  it.each([undefined, null, 42, {}])("rejects non-strings (%p)", (value) => {
    expect(normaliseApiKey(value)).toBeNull();
  });
});

describe("keyPrefix", () => {
  it("shows the prefix and four characters", () => {
    expect(keyPrefix(KEY)).toBe("hl_live_aaaa");
  });
});
