import type { NextConfig } from "next";

// STATIC_EXPORT=1 builds the static site for GitHub Pages (the API lives in the Cloudflare Worker).
// NEXT_PUBLIC_BASE_PATH is "/partsmith" there, since Pages serves the repo under that path.
const staticExport = process.env.STATIC_EXPORT === "1";

const config = {
  reactStrictMode: true,
  agentRules: false,
  experimental: { agentUpgrade: false },
  ...(staticExport ? { output: "export" as const, trailingSlash: true } : {}),
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || undefined,
} as NextConfig;

export default config;
