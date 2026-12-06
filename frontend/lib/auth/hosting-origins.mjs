export const VIREAD_LEGACY_VERCEL_HOST = "viread.vercel.app";
export const VIREAD_CANONICAL_VERCEL_ORIGIN =
  "https://viread-frontend.vercel.app";

export function canonicalizeVireadOrigin(origin) {
  return origin === `https://${VIREAD_LEGACY_VERCEL_HOST}`
    ? VIREAD_CANONICAL_VERCEL_ORIGIN
    : origin;
}

export function publicHttpsOrigin(name, value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(name + ": expected an HTTPS origin");
  }

  const hostname = parsed.hostname.toLowerCase();
  const reserved =
    hostname === "localhost" ||
    hostname === "example.com" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".invalid") ||
    hostname.endsWith(".test") ||
    hostname.endsWith(".example") ||
    hostname.endsWith(".example.com") ||
    hostname.startsWith("example.") ||
    /^\d+(?:\.\d+){3}$/.test(hostname) ||
    hostname.includes(":");

  if (
    parsed.protocol !== "https:" ||
    !hostname.includes(".") ||
    reserved ||
    parsed.username ||
    parsed.password ||
    (parsed.port && parsed.port !== "443") ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      name +
        ": must be a public HTTPS origin without a path, query, credentials, or nonstandard port",
    );
  }

  return parsed.origin;
}

// Vercel cung cấp tên miền production ở cả build và runtime, kể cả trên Preview.
export function vercelProductionOrigin(env) {
  const host = env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (
    env.VERCEL_ENV !== "production" ||
    !host ||
    !/^[a-z0-9.-]+$/i.test(host)
  ) {
    return null;
  }
  try {
    return canonicalizeVireadOrigin(
      publicHttpsOrigin("VERCEL_PROJECT_PRODUCTION_URL", `https://${host}`),
    );
  } catch {
    return null;
  }
}
