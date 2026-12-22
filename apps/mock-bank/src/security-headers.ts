import { STYLE } from './ui';

/**
 * Security headers for the mock bank's HTML pages. The pages have no script and one inline <style>
 * (ui.ts STYLE), allowed by its exact SHA-256 hash rather than 'unsafe-inline'. Forms post to this
 * origin only; the pages may not be framed.
 */
let styleHash: Promise<string> | undefined;
export function styleSourceHash(): Promise<string> {
  styleHash ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(STYLE)).then((d) => {
    const b = new Uint8Array(d);
    let bin = '';
    for (const x of b) bin += String.fromCharCode(x);
    return `'sha256-${btoa(bin)}'`;
  });
  return styleHash;
}

export async function htmlSecurityHeaders(): Promise<Record<string, string>> {
  const csp = [
    "default-src 'self'",
    "script-src 'none'",
    `style-src ${await styleSourceHash()}`,
    "img-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  return {
    'content-security-policy': csp,
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    // 'no-referrer' would make browsers send `Origin: null` on our own form posts, and the pay/replay guard rejects that.
    'referrer-policy': 'same-origin',
  };
}
