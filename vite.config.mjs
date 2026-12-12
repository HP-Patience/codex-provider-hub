import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backend = process.env.VITE_BACKEND_URL || 'http://127.0.0.1:8787';
const devPort = Number(process.env.VITE_DEV_PORT || 5173);
const projectRoot = path.dirname(fileURLToPath(import.meta.url));

const identityPlugin = {
  name: 'provider-hub-identity',
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const pathname = new URL(request.url || '/', 'http://localhost').pathname;
      if (pathname !== '/__providerhub_identity') return next();
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.setHeader('cache-control', 'no-store');
      response.end(JSON.stringify({
        service: 'codex-provider-hub',
        projectRoot,
        pid: process.pid,
      }));
    });
  },
};

export default defineConfig({
  plugins: [identityPlugin],
  server: {
    host: '127.0.0.1',
    port: devPort,
    strictPort: true,
    proxy: {
      '/api': {
        target: backend,
        changeOrigin: false,
      },
      '/v1': {
        target: backend,
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
