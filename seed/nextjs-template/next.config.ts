import type { NextConfig } from "next";

const config: NextConfig = {
  // Produces a self-contained server in .next/standalone for a small container image.
  output: "standalone",
};

export default config;
