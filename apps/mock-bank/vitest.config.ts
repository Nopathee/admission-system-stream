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
            ENVIRONMENT: 'test',
            WEBHOOK_URL: 'https://web.test/api/webhooks/mock-bank',
            API_KEY: 'test-api-key',
            WEBHOOK_SECRET: 'test-webhook-secret',
          },
        },
      }),
    ],
    test: { include: ['test/**/*.test.ts'] },
  };
});
