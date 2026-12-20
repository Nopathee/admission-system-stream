import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { exportJWK, generateKeyPair } from 'jose';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));
  // Throwaway Access signing key, generated per test run (never committed): the public half is the
  // test JWKS the api trusts when ENVIRONMENT === 'test'; the private half lets tests mint tokens.
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const kid = 'test-access-key';
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' };
  const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: 'ES256' };
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // scripts/seed.ts input, so test/seed.test.ts can run the generated seed against a real D1.
            TEST_SEED_PROGRAMS_SQL: readFileSync(path.join(import.meta.dirname, 'seed', 'programs.sql'), 'utf8'),
            // Only the test runner gets 'test' (enables the Turnstile `test-pass` shortcut); wrangler.jsonc defaults to 'development'.
            ENVIRONMENT: 'test',
            PII_KEY: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
            HASH_PEPPER: 'test-pepper',
            WEBHOOK_SECRET: 'test-webhook-secret',
            MOCK_BANK_API_KEY: 'test-mock-bank-key',
            TURNSTILE_SECRET: 'test-turnstile',
            CF_AE_TOKEN: 'test-ae-token',
            ACCESS_TEST_JWKS: JSON.stringify({ keys: [publicJwk] }),
            TEST_ACCESS_PRIVATE_JWK: JSON.stringify(privateJwk),
          },
          // Task 6 builds the real mock-bank Worker; until then (and in unit tests) stub it.
          serviceBindings: {
            MOCK_BANK: () => new Response('mock-bank unavailable in tests', { status: 503 }),
          },
        },
      }),
    ],
    test: { include: ['test/**/*.test.ts'] },
  };
});
