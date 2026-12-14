import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  cacheMaxMemorySize: 0,
  serverExternalPackages: ["better-sqlite3"],
  experimental: {
    preloadEntriesOnStart: false,
  },
};

export default nextConfig;
