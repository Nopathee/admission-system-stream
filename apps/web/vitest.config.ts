import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';

export default defineConfig({
  plugins: [
    cloudflareTest({
      // The real config would demand a built ./dist; the proxy tests need only the Worker and a stub API.
      wrangler: { configPath: './wrangler.test.jsonc' },
      miniflare: {
        serviceBindings: {
          // Stub api Worker: echoes what it received so tests can see exactly what the proxy forwarded.
          API: async (req: Request) => {
            const url = new URL(req.url);
            const headers: Record<string, string> = {};
            req.headers.forEach((v, k) => (headers[k] = v));
            const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.text();
            return new Response(JSON.stringify({ stub: 'api', method: req.method, path: url.pathname, search: url.search, headers, body }), {
              status: url.pathname === '/api/created' ? 201 : 200,
              headers: { 'content-type': 'application/json', 'set-cookie': '__Host-sid=abc; HttpOnly; Secure; SameSite=Strict; Path=/', 'x-upstream': 'api' },
            });
          },
        },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'] },
});
