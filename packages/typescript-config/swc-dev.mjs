#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const RESTART_DELAY_MS = 150;
const args = process.argv.slice(2);
const nodeFlags = args.filter((arg) => arg.startsWith('-'));
const [entry = 'main', outDir = 'dist'] = args.filter((arg) => !arg.startsWith('-'));
const appRoot = process.cwd();
const entryFile = join(appRoot, outDir, entry);

let app;
let restartTimer;
let restartPending = false;
let stopping = false;

function startApp() {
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

const fromApp = createRequire(join(appRoot, 'package.json'));
const load = (specifier) => import(pathToFileURL(fromApp.resolve(specifier)).href);
const { swcDir } = await load('@swc/cli');
const { default: swcCliOptions } = await load('@swc/cli/lib/swc/options.js');

swcCliOptions.initProgram();
const options = swcCliOptions.default([process.execPath, 'swc', 'src', '--cli-config-file', 'swc-cli.json', '--watch']);
options.cliOptions.outDir = outDir;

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
