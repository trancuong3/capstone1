export const VIREAD_LEGACY_VERCEL_HOST: string;
export const VIREAD_CANONICAL_VERCEL_ORIGIN: string;

export function canonicalizeVireadOrigin(origin: string): string;

export function publicHttpsOrigin(name: string, value: string): string;

export function vercelProductionOrigin(env: NodeJS.ProcessEnv): string | null;
