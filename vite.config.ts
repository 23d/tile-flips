import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/** Dev-only helper: POST /__shot with {name, data} (a data URL) writes shots/<name>.png for debugging. */
function shotSaver(): Plugin {
  return {
    name: 'shot-saver',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__shot', (req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try {
            const { name, data } = JSON.parse(body) as { name: string; data: string };
            const safe = name.replace(/[^\w-]/g, '_');
            const b64 = data.split(',')[1];
            const dir = join(server.config.root, 'shots');
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${safe}.png`), Buffer.from(b64, 'base64'));
            res.end('ok');
          } catch (e) {
            res.statusCode = 400;
            res.end(String(e));
          }
        });
      });
    },
  };
}

export default defineConfig({
  // Relative asset paths so the build works from any sub-path (e.g. GitHub Pages /tile-flips/).
  base: './',
  // three.js alone is ~575 kB minified; the export stack is split out and lazy-loaded.
  build: { chunkSizeWarningLimit: 700 },
  plugins: [shotSaver()],
});
