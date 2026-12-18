export const DEFAULT_SUPPORT_EMAIL = 'support@sanayee.app';

/**
 * Resolves the configured public support email cleanly from client environment
 * config (`VITE_SUPPORT_EMAIL`), falling back safely to `support@sanayee.app`.
 * Strictly keeps all server secrets excluded.
 */
export function resolveSupportEmail(override?: unknown): string {
  const metaEnv =
    typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env as Record<string, unknown>)
      : undefined;
  const candidate =
    typeof override === 'string'
      ? override
      : typeof metaEnv?.VITE_SUPPORT_EMAIL === 'string'
        ? metaEnv.VITE_SUPPORT_EMAIL
        : '';
  const trimmed = candidate.trim();
  if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return DEFAULT_SUPPORT_EMAIL;
  }
  return trimmed;
}

export function buildSupportMailtoHref(email?: string): string {
  const resolved = resolveSupportEmail(email);
  return `mailto:${resolved}`;
}
