'use strict';

/**
 * sync-local-lib.js
 *
 * Copies the source files from the local @s-dimaio/alexa-remote workspace
 * (including the integrated lib/alexa-cookie subsystem) into
 * node_modules/@s-dimaio/alexa-remote without modifying package.json or package-lock.json.
 * This allows local development without using npm link (which can cause
 * module resolution issues).
 *
 * Usage (via npm scripts):
 *   npm run debug              - sync local lib + homey app run --r
 *   npm run debug:github       - npm install + homey app run --r (uses the GitHub tag)
 *   npm run app:install        - sync local lib + homey app install
 *   npm run app:install:github - npm install + homey app install (uses the GitHub tag)
 *   npm run publish            - sync local lib + homey app publish
 *
 * @module dev-scripts/sync-local-lib
 */

const fs = require('fs');
const path = require('path');

// Configuration

/**
 * Absolute path to the local @s-dimaio/alexa-remote workspace.
 * @type {string}
 */
const LOCAL_REMOTE_SRC = 'D:\\Workspace\\VSCode\\alexa-remote';

/**
 * Absolute path to the @s-dimaio/alexa-remote folder inside node_modules.
 * @type {string}
 */
const LOCAL_REMOTE_DEST = path.resolve(__dirname, '..', 'node_modules', '@s-dimaio', 'alexa-remote');

/**
 * Relative file and directory paths to copy from the alexa-remote workspace.
 * @type {string[]}
 */
const REMOTE_ITEMS = [
  'alexa-remote.js',
  'alexa-remote.d.ts',
  'alexa-http2push.js',
  'alexa-wsmqtt.js',
  'package.json',
  path.join('lib', 'avs-liveview.js'),
  path.join('lib', 'alexa-cookie', 'alexa-cookie.js'),
  path.join('lib', 'alexa-cookie', 'lib', 'proxy.js'),
];

// Helpers

/**
 * Recursively copies a directory from src to dest.
 *
 * @private
 * @method _copyDir
 * @param {string} src - The absolute path to the source directory (mandatory).
 * @param {string} dest - The absolute path to the destination directory (mandatory).
 * @returns {void}
 * @example
 * _copyDir('D:\\Workspace\\VSCode\\alexa-remote\\lib\\alexa-cookie', 'D:\\Workspace\\Homey\\com.dimapp.echobyamazon\\node_modules\\@s-dimaio\\alexa-remote\\lib\\alexa-cookie');
 */
function _copyDir(src, dest) {
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      _copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Copies a single item (file or directory) from srcDir to destDir.
 *
 * @private
 * @method _copyItem
 * @param {string} srcDir - Absolute base source directory (mandatory).
 * @param {string} destDir - Absolute base destination directory (mandatory).
 * @param {string} name - Relative item path to copy (mandatory).
 * @returns {void}
 * @example
 * _copyItem('D:\\Workspace\\VSCode\\alexa-remote', 'D:\\Workspace\\Homey\\com.dimapp.echobyamazon\\node_modules\\@s-dimaio\\alexa-remote', 'alexa-remote.js');
 */
function _copyItem(srcDir, destDir, name) {
  const srcPath = path.join(srcDir, name);
  const destPath = path.join(destDir, name);

  if (!fs.existsSync(srcPath)) {
    console.warn('  Warning - Source not found, skipping: ' + srcPath);
    return;
  }

  const stat = fs.statSync(srcPath);
  if (stat.isDirectory()) {
    _copyDir(srcPath, destPath);
  } else {
    const parentDir = path.dirname(destPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    fs.copyFileSync(srcPath, destPath);
  }

  console.log('  OK  ' + name);
}

// Main

console.log('');
console.log('sync-local-lib - Syncing local @s-dimaio/alexa-remote workspace to node_modules');
console.log('--- Syncing alexa-remote -> node_modules/@s-dimaio/alexa-remote ---');
console.log('   Source : ' + LOCAL_REMOTE_SRC);
console.log('   Dest   : ' + LOCAL_REMOTE_DEST);

if (fs.existsSync(LOCAL_REMOTE_SRC) && fs.existsSync(LOCAL_REMOTE_DEST)) {
  for (const item of REMOTE_ITEMS) {
    _copyItem(LOCAL_REMOTE_SRC, LOCAL_REMOTE_DEST, item);
  }
} else {
  console.warn('  Warning - @s-dimaio/alexa-remote source or destination missing');
}

console.log('');
console.log('Sync complete.');
console.log('');
