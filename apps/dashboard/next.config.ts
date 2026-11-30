import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The pnpm workspace root, so Next does not guess it from lockfiles.
  turbopack: { root: path.join(__dirname, "../..") },
  poweredByHeader: false,
};

export default nextConfig;
