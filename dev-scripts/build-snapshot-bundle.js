'use strict';

/**
 * Bundles pure-JS/WASM snapshot dependencies (`werift`, `h264decoder`, `jpeg-js`)
 * into a single readable CommonJS file (`lib/snapshot-deps.bundle.js`), avoiding
 * shipping ~30 MB of unused ESM, TypeScript `.d.ts`, `.map`, and `mediabunny` files
 * inside the Homey Pro app archive.
 *
 * @module dev-scripts/build-snapshot-bundle
 */

const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

async function build() {
  const entryFile = path.resolve(__dirname, '..', 'lib', 'snapshot-deps.entry.js');
  const outFile = path.resolve(__dirname, '..', 'lib', 'snapshot-deps.bundle.js');

  await esbuild.build({
    entryPoints: [entryFile],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    minify: false,
    sourcemap: false,
    external: ['mediabunny']
  });

  const stat = fs.statSync(outFile);
  console.log(
    `[build-snapshot-bundle] Built ${path.basename(outFile)}: ${(stat.size / (1024 * 1024)).toFixed(2)} MB`
  );
}

build().catch((err) => {
  console.error('[build-snapshot-bundle] Build failed:', err);
  process.exit(1);
});
