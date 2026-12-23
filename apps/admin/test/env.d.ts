export {};

declare global {
  namespace Cloudflare {
    interface Env {
      API: Fetcher;
    }
    interface GlobalProps {
      mainModule: typeof import('../worker/index');
    }
  }
}
