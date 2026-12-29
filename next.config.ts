import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  agentRules: false,
  // Read from disk at runtime by the receipt image renderer.
  outputFileTracingIncludes: { "/**": ["./src/assets/fonts/*.woff"] },
  headers: async () => [
    {
      source: "/:path*",
      headers: [
        { key: "x-content-type-options", value: "nosniff" },
        { key: "referrer-policy", value: "same-origin" },
        { key: "x-frame-options", value: "DENY" },
        { key: "permissions-policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
        { key: "strict-transport-security", value: "max-age=31536000" },
      ],
    },
    { source: "/r/:path*", headers: [{ key: "cache-control", value: "no-store, max-age=0" }] },
  ],
};

export default nextConfig;
