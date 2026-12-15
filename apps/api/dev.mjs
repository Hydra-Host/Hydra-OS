#!/usr/bin/env node
// Development runner of the hub: swc compiles src into dist and watches it, and the hub restarts after each compiled change.
// The arguments go to node before the entry file: start:debug passes --inspect.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const RESTART_DELAY_MS = 150;
const nodeFlags = process.argv.slice(2);
const entryFile = join(import.meta.dirname, 'dist', 'main');

let app;
let restartTimer;
let restartPending = false;
let stopping = false;

function startApp() {
  // The stale-process reaper of the local stack finds a hub by `apps/api/dist/main` in the arguments of a node process.
  app = spawn(process.execPath, ['--enable-source-maps', ...nodeFlags, entryFile], { stdio: 'inherit' });
  app.on('exit', (code) => {
    app = undefined;
    if (stopping) process.exit(code ?? 0);
    if (restartPending) {
      restartPending = false;
      startApp();
    }
  });
}

function restartApp() {
  if (stopping) return;
  if (!app) {
    startApp();
  } else if (!restartPending) {
    // The next hub starts from the exit handler, when this one has released its port.
    restartPending = true;
    app.kill('SIGTERM');
  }
}

function stop(signal) {
  stopping = true;
  clearTimeout(restartTimer);
  if (!app) process.exit(0);
  app.kill(signal);
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('exit', () => app?.kill());

// The swc CLI keeps the working directory that it finds when it loads, so it loads after the change of directory.
process.chdir(import.meta.dirname);
const { swcDir } = await import('@swc/cli');
const { default: swcCliOptions } = await import('@swc/cli/lib/swc/options.js');

// The parser of the swc CLI, on the arguments of the build script: both compile with the same options.
swcCliOptions.initProgram();
const options = swcCliOptions.default([process.execPath, 'swc', 'src', '--cli-config-file', 'swc-cli.json', '--watch']);

await swcDir({
  ...options,
  callbacks: {
    onSuccess: ({ compiled, filename }) => {
      if (filename === undefined) {
        console.log(`Compiled ${compiled} files with swc.`);
        return;
      }
      console.log(`Compiled ${filename} with swc.`);
      clearTimeout(restartTimer);
      restartTimer = setTimeout(restartApp, RESTART_DELAY_MS);
    },
    onWatchReady: startApp,
  },
});
