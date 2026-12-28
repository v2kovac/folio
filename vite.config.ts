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
      if (fs.existsSync(assetsDir)) {
        for (const f of fs.readdirSync(assetsDir)) {
          if (/^pdfium-.*\.wasm$/.test(f)) {
            fs.rmSync(path.join(assetsDir, f), { force: true });
          }
        }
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
