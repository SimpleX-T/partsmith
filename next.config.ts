import type { NextConfig } from "next";
const config: NextConfig = { reactStrictMode: true, agentRules: false, experimental: { agentUpgrade: false } } as NextConfig;
export default config;
