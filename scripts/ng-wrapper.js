#!/usr/bin/env node
'use strict';


const {spawn} = require('node:child_process');
const path = require('node:path');
const {prepareFrontend} = require('./source-map-release');

/**
 * @param arg {String}
 * @return {boolean}
 */
function isConfigurationArgument(arg) {
  return arg.startsWith('--configuration=');
}

const command = process.argv[2];
const wrapperArgs = process.argv.slice(3);

// Mirror the historical behaviour: TAURI_DEBUG selects the Angular development
// configuration (maps + unoptimised output) unless an explicit configuration
// was requested.
const debugEnvironment = process.env.TAURI_DEBUG === 'true';
const hasEqualsConfiguration = wrapperArgs.find(isConfigurationArgument);
if (command === 'serve') {
  if (process.env.TAURI_DEV_HOST) {
    process.argv.push(`--host=${process.env.TAURI_DEV_HOST}`, '--disable-host-check');
  }
}
// The original switch fell through from `serve` into the `build` case, so the
// TAURI_DEBUG development configuration injection applies to both commands.
if ((command === 'build' || command === 'serve') && debugEnvironment && !hasEqualsConfiguration) {
  process.argv.push('--configuration=development');
}

/**
 * Whether this build is the debug/development path that must keep script and
 * style maps (and their mapping URLs) in `dist`. Every other build — the
 * default production `npm run ng build`, including the Tauri beforeBuildCommand
 * and the Windows x64/x86 release builds — is split into a clean package
 * frontend plus a separate uploadable source-map bundle.
 */
function keepsMaps() {
  const args = process.argv.slice(3);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--configuration=')) {
      return arg.slice('--configuration='.length).split(',')[0] === 'development';
    }
    if (arg === '--configuration' || arg === '-c') {
      return (args[i + 1] || '').split(',')[0] === 'development';
    }
  }
  return debugEnvironment && !hasEqualsConfiguration;
}

if (command === 'build') {
  // Run the Angular CLI in a child process so we can post-process its output
  // after a successful build without changing how `ng` itself is invoked.
  const ngBin = require.resolve('@angular/cli/bin/ng');
  const child = spawn(process.execPath, [ngBin, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: process.env,
  });

  const forwardSignal = (signal) => () => {
    try {
      child.kill(signal);
    } catch {
      // Child already gone.
    }
  };
  process.on('SIGINT', forwardSignal('SIGINT'));
  process.on('SIGTERM', forwardSignal('SIGTERM'));

  child.on('exit', (code) => {
    if (code !== 0) {
      process.exit(code == null ? 1 : code);
      return;
    }
    if (keepsMaps()) {
      console.log('[ng-wrapper] Development/debug build: keeping script and style source maps in dist.');
      process.exit(0);
      return;
    }
    try {
      const result = prepareFrontend({});
      console.log(
          `[ng-wrapper] Clean frontend ready in ${path.relative(process.cwd(), result.distDir)} ` +
          `(${result.removedMaps} standalone map file(s) removed, ${result.strippedReferences} mapping reference(s) stripped).`,
      );
      console.log(
          `[ng-wrapper] Source-map diagnostic bundle for variant "${result.variant}" ` +
          `staged at ${path.relative(process.cwd(), result.bundleDir)} for the Upload Source Maps step.`,
      );
    } catch (error) {
      console.error('[ng-wrapper] Failed to prepare the clean release frontend:', error);
      process.exit(1);
    }
    process.exit(0);
  });
} else {
  require('@angular/cli/bin/ng');
}
