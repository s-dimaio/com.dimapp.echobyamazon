'use strict';

/**
 * sync-local-lib.js
 *
 * Copies the source files from local alexa-remote and alexa-cookie library workspaces
 * into node_modules/alexa-remote2 and node_modules/alexa-cookie2 without modifying
 * package.json or package-lock.json.
 * This allows local development without using npm link (which can cause
 * module resolution issues).
 *
 * Usage (via npm scripts):
 *   npm run run:local    - sync + homey app run
 *   npm run run:github   - npm install + homey app run (uses the GitHub version)
 *
 * @module dev-scripts/sync-local-lib
 */

const fs = require('fs');
const path = require('path');

// Configuration

/**
 * Absolute path to the local alexa-remote workspace.
 * @type {string}
 */
const LOCAL_REMOTE_SRC = 'D:\\Workspace\\VSCode\\alexa-remote';

/** 
 * Absolute path to the alexa-remote2 folder inside node_modules.
 * @type {string}
 */
const LOCAL_REMOTE_DEST = path.resolve(__dirname, '..', 'node_modules', 'alexa-remote2');

/**
 * Files and directories to copy from the alexa-remote workspace.
 * @type {string[]}
 */
const REMOTE_ITEMS = [
  'alexa-remote.js',
  'alexa-remote.d.ts',
  'alexa-http2push.js',
  'alexa-wsmqtt.js',
  'package.json',
];

/**
 * Absolute path to the local alexa-cookie workspace.
 * @type {string}
 */
const LOCAL_COOKIE_SRC = 'D:\\Workspace\\VSCode\\alexa-cookie';

/** 
 * Absolute path to the alexa-cookie2 folder inside node_modules.
 * @type {string}
 */
const LOCAL_COOKIE_DEST = path.resolve(__dirname, '..', 'node_modules', 'alexa-cookie2');

/**
 * Files and directories to copy from the alexa-cookie workspace.
 * @type {string[]}
 */
const COOKIE_ITEMS = [
  'alexa-cookie.js',
  'package.json',
  'lib',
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
 * _copyDir('D:\\Workspace\\VSCode\\alexa-cookie\\lib', 'D:\\Workspace\\Homey\\com.dimapp.echobyamazon\\node_modules\\alexa-cookie2\\lib');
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
 * @param {string} name - Relative item name to copy (mandatory).
 * @returns {void}
 * @example
 * _copyItem('D:\\Workspace\\VSCode\\alexa-cookie', 'D:\\Workspace\\Homey\\com.dimapp.echobyamazon\\node_modules\\alexa-cookie2', 'alexa-cookie.js');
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
console.log('sync-local-lib - Syncing local workspaces to node_modules');

// 1. Sync alexa-remote
console.log('--- Syncing alexa-remote -> node_modules/alexa-remote2 ---');
console.log('   Source : ' + LOCAL_REMOTE_SRC);
console.log('   Dest   : ' + LOCAL_REMOTE_DEST);

if (fs.existsSync(LOCAL_REMOTE_SRC) && fs.existsSync(LOCAL_REMOTE_DEST)) {
  for (const item of REMOTE_ITEMS) {
    _copyItem(LOCAL_REMOTE_SRC, LOCAL_REMOTE_DEST, item);
  }
} else {
  console.warn('  Warning - alexa-remote source or destination missing');
}

// 2. Sync alexa-cookie
console.log('');
console.log('--- Syncing alexa-cookie -> node_modules/alexa-cookie2 ---');
console.log('   Source : ' + LOCAL_COOKIE_SRC);
console.log('   Dest   : ' + LOCAL_COOKIE_DEST);

if (fs.existsSync(LOCAL_COOKIE_SRC) && fs.existsSync(LOCAL_COOKIE_DEST)) {
  for (const item of COOKIE_ITEMS) {
    _copyItem(LOCAL_COOKIE_SRC, LOCAL_COOKIE_DEST, item);
  }
} else {
  console.warn('  Warning - alexa-cookie source or destination missing');
}

console.log('');
console.log('Sync complete - starting Homey app...');
console.log('');
