/**
 * Security headers for the staff SPA's static assets. One source of truth for:
 *  - responses the Worker builds itself (worker/index.ts), and
 *  - dist/_headers (emitted by vite.config.ts), which Workers Static Assets applies to every asset
 *    served without running the Worker (run_worker_first covers only /api/*).
 * Same policy as the web app minus Turnstile, plus `blob:` in img-src only: document image previews
 * are fetched as blobs and shown via URL.createObjectURL. PDFs are download-only (a blob: document
 * inherits this CSP, and object-src/frame-src 'none' would block the PDF viewer), so frames and
 * plugins stay fully disabled.
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const HSTS = 'max-age=63072000; includeSubDomains';

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'strict-transport-security': HSTS,
};

/** Contents of dist/_headers: every header above on every path. */
export function renderHeadersFile(): string {
  return ['/*', ...Object.entries(SECURITY_HEADERS).map(([k, v]) => `  ${k}: ${v}`), ''].join('\n');
}
