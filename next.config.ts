import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

// ponytail: static policy, so scripts need 'unsafe-inline' (Next's inline bootstrap). It still blocks
// third-party script/connect/frame/form targets. Upgrade to per-request nonces in proxy.ts once
// Next 16 proxy on Netlify has been verified on a real deploy.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`, // React dev tooling uses eval
  "style-src 'self' 'unsafe-inline'", // score bars use style attributes
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" },
    },
  },
  // The Postgres driver must not be bundled into route handlers.
  serverExternalPackages: ["postgres"],
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: csp },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        { key: "X-Robots-Tag", value: "noindex, nofollow" },
      ],
    }];
  },
  // Synthetic demo snapshots are read from disk at runtime by /api/me and /api/runs/refresh.
  outputFileTracingIncludes: { "/api/**": ["./fixtures/demo/**"] },
};

export default nextConfig;
