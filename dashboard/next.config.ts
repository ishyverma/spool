import type { NextConfig } from "next";

const config: NextConfig = {
  // Served next to the engine, never behind a public CDN: no telemetry, no image service.
  poweredByHeader: false,
  images: { unoptimized: true },
};

export default config;
