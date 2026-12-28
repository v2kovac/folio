import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

function pdfjsStaticAssets(): Plugin {
  const dirs = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
  const srcRoot = path.resolve(__dirname, 'node_modules/pdfjs-dist');
  const mimeTypes: Record<string, string> = {
    '.wasm': 'application/wasm',
    '.js': 'application/javascript',
    '.bcmap': 'application/octet-stream',
    '.pfb': 'application/octet-stream',
    '.ttf': 'font/ttf',
    '.icc': 'application/octet-stream',
  };

  return {
    name: 'pdfjs-static-assets',
    closeBundle() {
      const outRoot = path.resolve(__dirname, 'dist/pdfjs');
      for (const dir of dirs) {
        const src = path.join(srcRoot, dir);
        const dest = path.join(outRoot, dir);
        if (fs.existsSync(src)) {
          fs.cpSync(src, dest, { recursive: true });
        }
      }
      // Preload the 1.2MB PDF.js worker in index.html so browsers download it in parallel with index.js on cold boot
      const assetsDir = path.resolve(__dirname, 'dist/assets');
      const indexHtmlPath = path.resolve(__dirname, 'dist/index.html');
      if (fs.existsSync(assetsDir) && fs.existsSync(indexHtmlPath)) {
        const workerFile = fs.readdirSync(assetsDir).find((f) => f.startsWith('pdf.worker.min-') && f.endsWith('.mjs'));
        if (workerFile) {
          const html = fs.readFileSync(indexHtmlPath, 'utf8');
          const preloadTag = `    <link rel="preload" href="./assets/${workerFile}" as="script" crossorigin />\n  </head>`;
          if (!html.includes(workerFile)) {
            fs.writeFileSync(indexHtmlPath, html.replace('  </head>', preloadTag));
          }
        }
      }
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rel = (req.url || '').split('?')[0].replace(/^\/+/, '');
        const full = path.resolve(srcRoot, rel);
        if (!full.startsWith(srcRoot + path.sep) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
          return next();
        }
        res.setHeader('Content-Type', mimeTypes[path.extname(full)] || 'application/octet-stream');
        fs.createReadStream(full).pipe(res);
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [pdfjsStaticAssets()],
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
});
