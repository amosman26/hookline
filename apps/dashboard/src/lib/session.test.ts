jest.mock("next/headers", () => ({ cookies: jest.fn() }));

import { SESSION_MAX_AGE_SECONDS, sessionCookieOptions } from "./session";

describe("sessionCookieOptions", () => {
  it("is httpOnly, SameSite=Lax and scoped to the whole dashboard", () => {
    expect(sessionCookieOptions("production")).toEqual({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
      maxAge: SESSION_MAX_AGE_SECONDS,
    });
  });

  it("is Secure unless running in development or tests", () => {
    expect(sessionCookieOptions("development").secure).toBe(false);
    expect(sessionCookieOptions("test").secure).toBe(false);
    expect(sessionCookieOptions("staging").secure).toBe(true);
  });
});
