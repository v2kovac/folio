import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

function pdfiumWasmAsset(): Plugin {
  const wasmSrc = path.resolve(__dirname, 'node_modules/@embedpdf/pdfium/dist/pdfium.wasm');

  return {
    name: 'pdfium-wasm-asset',
    closeBundle() {
      const wasmDest = path.resolve(__dirname, 'dist/pdfium.wasm');
      if (fs.existsSync(wasmSrc)) {
        fs.copyFileSync(wasmSrc, wasmDest);
      }
      // Remove duplicate hashed pdfium-*.wasm emitted from Emscripten's unused locateFile fallback
      const assetsDir = path.resolve(__dirname, 'dist/assets');
      const precacheAssets: string[] = [];
      if (fs.existsSync(assetsDir)) {
        for (const f of fs.readdirSync(assetsDir)) {
          if (/^pdfium-.*\.wasm$/.test(f)) {
            fs.rmSync(path.join(assetsDir, f), { force: true });
          } else if (/^(index-|pdfiumWorker-).*\.(js|css)$/.test(f)) {
            precacheAssets.push(`./assets/${f}`);
          }
        }
      }
      // Inject core hashed shell & worker assets into dist/sw.js so SW install precaches them BEFORE Refresh!
      const swDest = path.resolve(__dirname, 'dist/sw.js');
      if (fs.existsSync(swDest) && precacheAssets.length > 0) {
        const swSrc = fs.readFileSync(swDest, 'utf8');
        const nextSw = swSrc.replace(
          'const PRECACHE_ASSETS = [];',
          `const PRECACHE_ASSETS = ${JSON.stringify(precacheAssets.sort())};`
        );
        fs.writeFileSync(swDest, nextSw);
      }
    },
    configureServer(server) {
      server.middlewares.use('/pdfium.wasm', (_req, res, next) => {
        if (!fs.existsSync(wasmSrc)) return next();
        res.setHeader('Content-Type', 'application/wasm');
        fs.createReadStream(wasmSrc).pipe(res);
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [pdfiumWasmAsset()],
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@embedpdf/pdfium'],
  },
});
