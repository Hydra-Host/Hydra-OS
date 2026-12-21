// Proves docker-deploy-check.cjs on deploy trees written to a temp directory: which files it follows
// from the hub's entries and from a workspace package's require targets, and which packages it reports.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

const SCRIPT = resolve(__dirname, '../../../docker-deploy-check.cjs');
const CLI_TIMEOUT_MS = 30_000;

const DeployCheckModule = z.object({
  checkDeployTree: z
    .function()
    .args(z.string())
    .returns(z.object({ status: z.number(), stdout: z.array(z.string()), stderr: z.array(z.string()) })),
});
const { checkDeployTree } = DeployCheckModule.parse(createRequire(__filename)(SCRIPT));

type Tree = Record<string, string | Record<string, unknown>>;

const HUB: Tree = {
  'package.json': { name: 'api' },
  'dist/main.js': 'require("./app.module");',
  'dist/app.module.js': 'const express = require("express");',
  'node_modules/express/package.json': { name: 'express' },
};

let root: string;

function write(tree: Tree): void {
  for (const [file, content] of Object.entries(tree)) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
}

function check(): { status: number; output: string } {
  const result = checkDeployTree(root);
  return { status: result.status, output: [...result.stdout, ...result.stderr].join('\n') };
}

function runCli(args: string[] = [root]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('docker-deploy-check.cjs', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'deploy-check-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('passes a tree that holds every package that the hub requires', () => {
    write(HUB);

    const { status, output } = check();

    expect(output).toContain('every required package is in the tree');
    expect(status).toBe(0);
  });

  it('reports a package that a file reached from dist/main.js requires', () => {
    write({ ...HUB, 'dist/app.module.js': 'require("./queue/queue.service");' });
    write({ 'dist/queue/queue.service.js': 'const { Queue } = require("bullmq");' });

    const { status, output } = check();

    expect(output).toContain('api: bullmq (dist/queue/queue.service.js)');
    expect(status).toBe(1);
  });

  it('reports a package that a script under dist/scripts requires', () => {
    write({ ...HUB, 'dist/scripts/layers/seed.js': 'require("pg");' });

    const { status, output } = check();

    expect(output).toContain('api: pg (dist/scripts/layers/seed.js)');
    expect(status).toBe(1);
  });

  it('reports a package behind a lazy import and a subpath specifier', () => {
    write({
      ...HUB,
      'dist/app.module.js': 'Promise.resolve().then(() => require("@aws-sdk/client-s3/commands"));',
    });

    const { status, output } = check();

    expect(output).toContain('api: @aws-sdk/client-s3 (dist/app.module.js)');
    expect(status).toBe(1);
  });

  it('ignores a file of the hub that no entry reaches', () => {
    write({ ...HUB, 'dist/common/logger-test-utils.js': 'const { vi } = require("vitest");' });

    expect(check().status).toBe(0);
  });

  it('ignores builtin modules, relative files that are no script and the name of the package itself', () => {
    write({
      ...HUB,
      'dist/app.module.js': 'require("node:fs"); require("path"); require("./regions.json"); require("api/x");',
      'dist/regions.json': '[]',
    });

    expect(check().status).toBe(0);
  });

  it('follows the require target of a workspace package and reports what it requires', () => {
    write({
      ...HUB,
      'node_modules/@hydrahost/plugin-maps/package.json': {
        name: '@hydrahost/plugin-maps',
        exports: { './backend': { types: './backend/index.ts', require: './dist/cjs/backend/index.js' } },
      },
      'node_modules/@hydrahost/plugin-maps/dist/cjs/backend/index.js': 'require("./maps.service");',
      'node_modules/@hydrahost/plugin-maps/dist/cjs/backend/maps.service.js': 'require("d3-geo");',
    });

    const { status, output } = check();

    expect(output).toContain('@hydrahost/plugin-maps: d3-geo (dist/cjs/backend/maps.service.js)');
    expect(status).toBe(1);
  });

  it('does not follow the import target of a workspace package', () => {
    write({
      ...HUB,
      'node_modules/@hydrahost/plugin-maps/package.json': {
        name: '@hydrahost/plugin-maps',
        exports: { './frontend': { import: './dist/esm/frontend/index.js' } },
      },
      'node_modules/@hydrahost/plugin-maps/dist/esm/frontend/index.js': 'import { Map } from "lucide-react";',
    });

    expect(check().status).toBe(0);
  });

  it('follows a nested require condition and no nested import condition', () => {
    write({
      ...HUB,
      'node_modules/@hydrahost/plugin-maps/package.json': {
        name: '@hydrahost/plugin-maps',
        exports: {
          './backend': { require: { types: './dist/cjs/backend.d.ts', default: './dist/cjs/backend.js' } },
          './frontend': { import: { types: './dist/esm/frontend.d.ts', default: './dist/esm/frontend.js' } },
        },
      },
      'node_modules/@hydrahost/plugin-maps/dist/cjs/backend.js': 'require("d3-geo");',
      'node_modules/@hydrahost/plugin-maps/dist/esm/frontend.js': 'import { Map } from "lucide-react";',
    });

    const { status, output } = check();

    expect(output).toContain('@hydrahost/plugin-maps: d3-geo (dist/cjs/backend.js)');
    expect(output).not.toContain('lucide-react');
    expect(status).toBe(1);
  });

  it('follows every script of the dist of a workspace package that has no exports map', () => {
    write({
      ...HUB,
      'node_modules/@repo/layers/package.json': { name: '@repo/layers', main: './dist/index.js' },
      'node_modules/@repo/layers/dist/index.js': 'module.exports = {};',
      'node_modules/@repo/layers/dist/rules/gpu.js': 'require("semver");',
    });

    const { status, output } = check();

    expect(output).toContain('@repo/layers: semver (dist/rules/gpu.js)');
    expect(status).toBe(1);
  });

  it('reads the static imports of an ES module that a require target names', () => {
    write({
      ...HUB,
      'node_modules/@repo/auth/package.json': { name: '@repo/auth', type: 'module', main: './dist/index.js' },
      'node_modules/@repo/auth/dist/index.js':
        'import { betterAuth } from "better-auth";\nexport * from "./rbac.js";\n',
      'node_modules/@repo/auth/dist/rbac.js': 'import "reflect-metadata";\n',
      'node_modules/better-auth/package.json': { name: 'better-auth' },
    });

    const { status, output } = check();

    expect(output).toContain('@repo/auth: reflect-metadata (dist/rbac.js)');
    expect(output).not.toContain('better-auth');
    expect(status).toBe(1);
  });

  it('follows every script below a wildcard target, but for test output', () => {
    write({
      ...HUB,
      'node_modules/@repo/utils/package.json': { name: '@repo/utils', exports: { './*': './dist/*.js' } },
      'node_modules/@repo/utils/dist/cidr.js': 'require("ip-address");',
      'node_modules/@repo/utils/dist/__test__/fixtures.js': 'require("vitest");',
      'node_modules/@repo/utils/dist/cidr.spec.js': 'require("vitest");',
    });

    const { status, output } = check();

    expect(output).toContain('@repo/utils: ip-address (dist/cidr.js)');
    expect(output).not.toContain('vitest');
    expect(status).toBe(1);
  });

  it('accepts a missing package that the requiring package lists as optional', () => {
    write({
      ...HUB,
      'node_modules/@repo/telemetry/package.json': {
        name: '@repo/telemetry',
        main: './dist/index.js',
        optionalDependencies: { '@opentelemetry/exporter-jaeger': '^2.0.0' },
        peerDependencies: { pino: '^9.0.0' },
        peerDependenciesMeta: { pino: { optional: true } },
      },
      'node_modules/@repo/telemetry/dist/index.js': 'require("@opentelemetry/exporter-jaeger"); require("pino");',
    });

    expect(check().status).toBe(0);
  });

  it('finds a package in the node_modules of the package that requires it', () => {
    write({
      ...HUB,
      'node_modules/@repo/crypto/package.json': { name: '@repo/crypto', main: './dist/index.js' },
      'node_modules/@repo/crypto/dist/index.js': 'require("@noble/curves/ed25519");',
      'node_modules/@repo/crypto/node_modules/@noble/curves/package.json': { name: '@noble/curves' },
    });

    expect(check().status).toBe(0);
  });

  it('refuses a directory that holds no dist/main.js', () => {
    write({ 'package.json': { name: 'api' } });

    const { status, output } = check();

    expect(output).toContain('usage: node docker-deploy-check.cjs <deploy-dir>');
    expect(status).toBe(2);
  });

  it('prints each missing package on stderr and exits 1 as the command of the image build', { timeout: CLI_TIMEOUT_MS }, () => {
    write({ ...HUB, 'dist/scripts/layers/seed.js': 'require("pg");' });

    const { status, stdout, stderr } = runCli();

    expect(stderr).toContain('api: pg (dist/scripts/layers/seed.js)');
    expect(stdout).toBe('');
    expect(status).toBe(1);
  });

  it('prints the summary on stdout and exits 0 for a complete tree', { timeout: CLI_TIMEOUT_MS }, () => {
    write(HUB);

    const { status, stdout, stderr } = runCli();

    expect(stdout).toContain('every required package is in the tree');
    expect(stderr).toBe('');
    expect(status).toBe(0);
  });

  it('prints the usage on stderr and exits 2 with no argument', { timeout: CLI_TIMEOUT_MS }, () => {
    const { status, stdout, stderr } = runCli([]);

    expect(stderr).toContain('usage: node docker-deploy-check.cjs <deploy-dir>');
    expect(stdout).toBe('');
    expect(status).toBe(2);
  });
});
