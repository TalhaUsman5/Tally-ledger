import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Self-contained server bundle for the Docker image (web/Dockerfile).
  output: 'standalone',
  // Lets a phone on the same Wi-Fi open the dev server by the PC's LAN IP
  // (private ranges only; dev-server setting, ignored in production).
  allowedDevOrigins: ['192.168.*.*', '10.*.*.*', '172.*.*.*'],
  // Bottom corners are taken by the mobile tab bar.
  devIndicators: { position: 'top-right' },
  partialPrefetching: true,
  turbopack: {
    // The repo root has its own lockfile (the API); this app is self-contained.
    root: path.resolve(import.meta.dirname),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
