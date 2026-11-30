import type { ProjectResult } from "./hookline-api";
import { checkSignIn, SIGN_IN_ERRORS } from "./sign-in";

const KEY = `hl_live_${"b".repeat(43)}`;
const project = { id: "p1", name: "Acme", createdAt: "2026-11-30T10:00:00.000Z" };

function answer(result: ProjectResult) {
  return jest.fn(async (_key: string) => result);
}

describe("checkSignIn", () => {
  it("signs in with a key the API accepts", async () => {
    const lookUp = answer({ status: "ok", project });
    await expect(checkSignIn(` ${KEY} `, lookUp)).resolves.toEqual({ ok: true, key: KEY, project });
    expect(lookUp).toHaveBeenCalledWith(KEY);
  });

  it("turns away a malformed key without calling the API", async () => {
    const lookUp = answer({ status: "ok", project });
    await expect(checkSignIn("hl_live_short", lookUp)).resolves.toEqual({
      ok: false,
      error: SIGN_IN_ERRORS.malformed,
    });
    await expect(checkSignIn(null, lookUp)).resolves.toMatchObject({ ok: false });
    expect(lookUp).not.toHaveBeenCalled();
  });

  it("reports a key the API refuses", async () => {
    await expect(checkSignIn(KEY, answer({ status: "unauthorized" }))).resolves.toEqual({
      ok: false,
      error: SIGN_IN_ERRORS.unauthorized,
    });
  });

  it("reports an API that can't be reached", async () => {
    await expect(
      checkSignIn(KEY, answer({ status: "unavailable", reason: "timeout" })),
    ).resolves.toEqual({ ok: false, error: SIGN_IN_ERRORS.unavailable });
  });
});
