// next/jest compiles TypeScript with the Next.js compiler (SWC), so the tests
// see the same module and JSX settings as the app.
import nextJest from "next/jest.js";

const createJestConfig = nextJest({ dir: import.meta.dirname });

/** @type {import('jest').Config} */
export default createJestConfig({
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  moduleNameMapper: { "^@/(.*)$": "<rootDir>/src/$1" },
});
