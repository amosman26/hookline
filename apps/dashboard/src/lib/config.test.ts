import { apiBaseUrl } from "./config";

describe("apiBaseUrl", () => {
  it("defaults to the local API", () => {
    expect(apiBaseUrl({})).toBe("http://localhost:3000");
    expect(apiBaseUrl({ HOOKLINE_API_URL: "  " })).toBe("http://localhost:3000");
  });

  it("drops trailing slashes", () => {
    expect(apiBaseUrl({ HOOKLINE_API_URL: "https://api.example.com/" })).toBe(
      "https://api.example.com",
    );
    expect(apiBaseUrl({ HOOKLINE_API_URL: "http://api:3000/hookline//" })).toBe(
      "http://api:3000/hookline",
    );
  });

  it("refuses values that aren't http(s) URLs", () => {
    expect(() => apiBaseUrl({ HOOKLINE_API_URL: "localhost:3000x" })).toThrow(/http or https/);
    expect(() => apiBaseUrl({ HOOKLINE_API_URL: "not a url" })).toThrow(/not a valid URL/);
  });
});
