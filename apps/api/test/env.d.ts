import type { D1Migration } from '@cloudflare/vitest-pool-workers';
import type { Env as ApiEnv } from '../src/env';

declare global {
  namespace Cloudflare {
    interface Env extends ApiEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** apps/api/seed/programs.sql (see vitest.config.ts). */
      TEST_SEED_PROGRAMS_SQL: string;
      /** Private half of the per-run test Access key (see vitest.config.ts). */
      TEST_ACCESS_PRIVATE_JWK: string;
    }
    interface GlobalProps {
      mainModule: typeof import('../src/index');
    }
  }
}
