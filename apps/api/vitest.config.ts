import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Only the test runner gets 'test' (enables the Turnstile `test-pass` shortcut); wrangler.jsonc defaults to 'development'.
            ENVIRONMENT: 'test',
            PII_KEY: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
            HASH_PEPPER: 'test-pepper',
            WEBHOOK_SECRET: 'test-webhook-secret',
            MOCK_BANK_API_KEY: 'test-mock-bank-key',
            TURNSTILE_SECRET: 'test-turnstile',
            CF_AE_TOKEN: 'test-ae-token',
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
