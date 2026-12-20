import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { renderHeadersFile } from './worker/security-headers';

/** Emits dist/_headers so Workers Static Assets serves every asset with the security headers/CSP. */
function securityHeadersFile(): Plugin {
  return {
    name: 'adm-security-headers-file',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '_headers', source: renderHeadersFile() });
    },
  };
}

export default defineConfig({
  plugins: [react(), securityHeadersFile()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
});
