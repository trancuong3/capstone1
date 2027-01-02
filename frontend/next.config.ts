import fs from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

import {
  VIREAD_CANONICAL_VERCEL_ORIGIN,
  VIREAD_LEGACY_VERCEL_HOST,
} from "./lib/auth/hosting-origins.mjs";

function resolveTurbopackRoot(): string | undefined {
  if (process.env.TURBOPACK_ROOT) {
    return process.env.TURBOPACK_ROOT;
  }
  const projectDir = path.resolve(process.cwd());
  const nodeModulesPath = path.join(projectDir, "node_modules");
  try {
    const realNodeModules = fs.realpathSync(nodeModulesPath);
    const relative = path.relative(projectDir, realNodeModules);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
      return undefined;
    }
    const projectParts = projectDir.split(path.sep);
    const targetParts = realNodeModules.split(path.sep);
    const shared: string[] = [];
    for (
      let i = 0;
      i < Math.min(projectParts.length, targetParts.length);
      i += 1
    ) {
      if (projectParts[i].toLowerCase() !== targetParts[i].toLowerCase()) break;
      shared.push(projectParts[i]);
    }
    if (shared.length === 0) return undefined;
    const ancestor = shared.join(path.sep) || path.sep;
    return ancestor.endsWith(":") ? `${ancestor}${path.sep}` : ancestor;
  } catch {
    return undefined;
  }
}

function extractOrigin(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function buildContentSecurityPolicy(): string {
  const isDev = process.env.NODE_ENV === "development";
  const supabaseOrigin = extractOrigin(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const apiOrigin = extractOrigin(process.env.NEXT_PUBLIC_API_URL);
  const isLocalApi =
    !apiOrigin ||
    apiOrigin.startsWith("http://127.0.0.1") ||
    apiOrigin.startsWith("http://localhost");

  const connectSources = new Set<string>([
    "'self'",
    "blob:",
    "https://*.supabase.co",
    "wss://*.supabase.co",
    "https://huggingface.co",
    "https://*.huggingface.co",
    "https://*.hf.co",
  ]);
  if (supabaseOrigin) {
    connectSources.add(supabaseOrigin);
    connectSources.add(supabaseOrigin.replace(/^http/, "ws"));
  }
  if (apiOrigin) {
    connectSources.add(apiOrigin);
    connectSources.add(apiOrigin.replace(/^http/, "ws"));
  }
  if (isDev || isLocalApi) {
    connectSources.add("http://127.0.0.1:*");
    connectSources.add("http://localhost:*");
    connectSources.add("ws://127.0.0.1:*");
    connectSources.add("ws://localhost:*");
  }

  // Local development serves page images and audio from the configured loopback API.
  // Never allow arbitrary HTTP origins or relax the production media policy.
  const localMediaOrigin =
    isDev &&
    apiOrigin &&
    /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(apiOrigin)
      ? ` ${apiOrigin}`
      : "";

  const formActionSources = new Set<string>([
    "'self'",
    "https://*.supabase.co",
  ]);
  if (supabaseOrigin) {
    formActionSources.add(supabaseOrigin);
  }

  // Chỉ cho tải script và iframe Turnstile khi bản build có site key công khai.
  const challengeOrigin = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim()
    ? " https://challenges.cloudflare.com"
    : "";
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:${challengeOrigin}${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' https: blob: data:${localMediaOrigin}`,
    `media-src 'self' https: blob: data:${localMediaOrigin}`,
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    `connect-src ${Array.from(connectSources).join(" ")}`,
    ...(challengeOrigin ? [`frame-src 'self'${challengeOrigin}`] : []),
    "object-src 'none'",
    "base-uri 'self'",
    `form-action ${Array.from(formActionSources).join(" ")}`,
    "frame-ancestors 'none'",
  ];

  return directives.join("; ");
}

const turbopackRoot = resolveTurbopackRoot();
const isPlaywrightDev =
  process.env.NODE_ENV === "development" &&
  process.env.PLAYWRIGHT_AUTH_FIXTURES === "1";

// Keep the asset URL and the worker's integrity check identical across encodings.
// Only complete requests with a positive, explicit Brotli preference qualify.
const acceptsBrotli = {
  has: [
    {
      type: "header" as const,
      key: "accept-encoding",
      value: String.raw`(?:[^,]*,)*\s*[bB][rR]\s*(?:;\s*[qQ]\s*=\s*(?:1(?:\.0{0,3})?|0\.(?:[1-9]\d{0,2}|0[1-9]\d?|00[1-9]))\s*)?(?:,.*)?`,
    },
  ],
  missing: [{ type: "header" as const, key: "range" }],
};
// Only these two v1 binaries are pinned at preparation AND checked by the
// reader on every load. New bytes require a new versioned path. Never extend
// this lifetime to worker code, books, OCR results or captured frames.
const visionBinaryCache = "private, max-age=2592000, immutable";
const visionFiles = [
  {
    source: "/reading-comfort/v1/face_landmarker_reader.task",
    mime: "application/octet-stream",
  },
  {
    source: "/reading-comfort/v1/wasm/vision_wasm_module_internal.wasm",
    mime: "application/wasm",
  },
].filter(({ source }) =>
  fs.existsSync(path.join(process.cwd(), "public", source)),
);
const packedVisionFiles = visionFiles.filter(({ source }) =>
  fs.existsSync(path.join(process.cwd(), "public", source + ".br")),
);

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  allowedDevOrigins: ["127.0.0.1"],
  webpack:
    isPlaywrightDev && !process.env.TURBOPACK
      ? (config) => {
          // Ảnh chụp và báo cáo được ghi giữa các thao tác. Nếu theo dõi chúng,
          // Webpack sẽ ghi lại manifest và các chunk ngay khi trình duyệt đang tải.
          const ignored: RegExp = config.watchOptions.ignored;
          config.watchOptions = {
            ...config.watchOptions,
            ignored: new RegExp(
              `${ignored.source}|(?:^|/)(?:test-results|playwright-report)(?:/|$)`,
              ignored.flags,
            ),
          };
          return config;
        }
      : undefined,
  reactStrictMode: true,
  // The floating development badge covers the previous-phrase button on
  // narrow screens. Build and runtime errors are still shown by Next.
  devIndicators: false,
  poweredByHeader: false,
  images: {
    formats: ["image/avif", "image/webp"],
  },
  experimental: {
    optimizePackageImports: ["lucide-react"],
    ...(isPlaywrightDev
      ? {
          cpus: 1,
          workerThreads: true,
          devMemoryThresholdRestart: false,
          serverComponentsHmrCache: false,
          webpackMemoryOptimizations: true,
        }
      : {}),
  },
  ...(isPlaywrightDev
    ? {
        onDemandEntries: {
          maxInactiveAge: 60 * 60 * 1000,
          pagesBufferLength: 100,
        },
      }
    : {}),
  ...(turbopackRoot ? { turbopack: { root: turbopackRoot } } : {}),
  async rewrites() {
    return {
      beforeFiles: packedVisionFiles.map(({ source }) => ({
        source,
        ...acceptsBrotli,
        destination: source + ".br",
      })),
      afterFiles: [],
      fallback: [],
    };
  },
  async redirects() {
    // Trình duyệt phải vào đúng origin đã được Render cho phép trước khi tạo phiên.
    return [
      {
        source: "/:path*",
        has: [
          {
            type: "host",
            value: VIREAD_LEGACY_VERCEL_HOST.replaceAll(".", "\\."),
          },
        ],
        destination: `${VIREAD_CANONICAL_VERCEL_ORIGIN}/:path*`,
        permanent: false,
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/wasm/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/images/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/audio/voice-previews/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/audio/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/workers/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=3600, stale-while-revalidate=86400",
          },
        ],
      },
      {
        source: "/:path*",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(self)",
          },
          ...(process.env.NODE_ENV !== "development"
            ? [
                {
                  key: "Strict-Transport-Security",
                  value: "max-age=63072000; includeSubDomains; preload",
                },
              ]
            : []),
          {
            key: "Content-Security-Policy",
            value: buildContentSecurityPolicy(),
          },
        ],
      },
      // The OAuth callback can carry a one-time code. Its route handler's
      // policy must also win when Next applies the catch-all headers above.
      {
        source: "/auth/callback",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        // The opt-in vision worker may only load its local SDK, WASM and model.
        source: "/reading-comfort/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'",
          },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
          { key: "Cache-Control", value: "private, max-age=86400" },
        ],
      },
      ...visionFiles.map(({ source }) => ({
        source,
        headers: [
          { key: "Vary", value: "Accept-Encoding" },
          { key: "Cache-Control", value: visionBinaryCache },
        ],
      })),
      ...packedVisionFiles.map(({ source, mime }) => ({
        source,
        ...acceptsBrotli,
        headers: [
          { key: "Content-Type", value: mime },
          { key: "Content-Encoding", value: "br" },
          {
            key: "Cache-Control",
            value: visionBinaryCache + ", no-transform",
          },
        ],
      })),
    ];
  },
};

export default nextConfig;
