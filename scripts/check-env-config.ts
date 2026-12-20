// Fails if any app's wrangler.jsonc still has a `<fill-in: …>` placeholder in the given env block.
// deploy.yml runs it before touching Cloudflare, so a half-configured env never deploys
// (wrangler would happily deploy a placeholder ALERT_EMAIL or ACCESS_AUD).
//
//   node scripts/check-env-config.ts staging
//
// Parser limits (deliberately tiny, no JSONC dependency):
// - only whole-line `//` comments are stripped; a `//` comment after a value on the same line breaks it
// - no `/* … */` block comments
// - no trailing commas
// The files fail to parse (and the script exits non-zero) if any of these appear, so the limits fail safe.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const APPS = ['api', 'mock-bank', 'web', 'admin'];
const env = process.argv[2];
if (env !== 'staging' && env !== 'production') {
  console.error('usage: node scripts/check-env-config.ts <staging|production>');
  process.exit(2);
}

/** Our wrangler.jsonc files only use whole-line `//` comments. */
const parseJsonc = (text: string): unknown => JSON.parse(text.split('\n').filter((l) => !l.trimStart().startsWith('//')).join('\n'));

const root = path.resolve(import.meta.dirname, '..');
let missing = 0;
for (const app of APPS) {
  const file = path.join(root, 'apps', app, 'wrangler.jsonc');
  const config = parseJsonc(readFileSync(file, 'utf8')) as { env?: Record<string, unknown> };
  const block = config.env?.[env];
  if (!block) {
    console.error(`apps/${app}/wrangler.jsonc: no env.${env} block`);
    missing++;
    continue;
  }
  const walk = (v: unknown, at: string): void => {
    if (typeof v === 'string' && v.includes('<fill-in')) {
      console.error(`apps/${app}/wrangler.jsonc: env.${env}${at} = ${v}`);
      missing++;
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
  };
  walk(block, '');
}
if (missing > 0) {
  console.error(`\n${missing} value(s) for env "${env}" still need filling in (see README "ตั้งค่า Cloudflare ตั้งแต่ศูนย์").`);
  process.exit(1);
}
console.log(`wrangler.jsonc env.${env}: no placeholders left in ${APPS.join(', ')}`);
