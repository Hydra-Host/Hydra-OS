// Bridge dependency boundary rules.
// Phase 0: report violations as warnings without blocking CI; only the wire seam rule is an error.
const path = require('node:path');
const { scanZctrlFiles, WIRE_MEMBERS } = require('./apps/zctrl/tools/tiers.cjs');
// Convert tier patterns into dependency-cruiser path patterns.
const bridgeSrc = '^apps/zctrl/src/';

// Build tier patterns from files classified by the shared tier function.
const filesByTier = {
  core: [],
  foundation: [],
  features: [],
  workflows: [],
  app: [],
};

for (const file of scanZctrlFiles()) {
  filesByTier[file.category].push(file.path);
}
const srcPaths = (files) =>
  files.map((file) => bridgeSrc + file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$').join('|');
const tierPaths = (name) => srcPaths(filesByTier[name]);

const corePaths = tierPaths('core');
const foundationPaths = tierPaths('foundation');
const appPaths = tierPaths('app');
const workflowPaths = tierPaths('workflows');
const seamExemptPaths = ['^apps/zctrl/src/wire/', '/__test__/', '\\.(spec|test)\\.ts$'].join('|');
module.exports = {
  forbidden: [
    {
      name: 'wire-through-seam',
      comment: 'Outside its own directory, a hub-visible wire module is imported through apps/zctrl/src/wire.',
      severity: 'error',
      from: {
        // $1 is the importer's directory.
        path: '^(apps/zctrl/src/|apps/zctrl/src/.*/)[^/]+\\.ts$',
        pathNot: seamExemptPaths,
      },
      to: {
        path: srcPaths(WIRE_MEMBERS),
        pathNot: '^$1[^/]+$',
      },
    },
    {
      name: 'no-circular',
      severity: 'warn',
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: 'core-only-core',
      severity: 'warn',
      from: {
        path: corePaths,
      },
      to: {
        path: bridgeSrc,
        pathNot: corePaths,
      },
    },
    {
      name: 'core-no-io',
      severity: 'warn',
      from: {
        path: corePaths,
      },
      to: {
        path: '^(node:)?(net|dgram|child_process|https?|tls|fs(/promises)?)$|node_modules/(@nestjs|ioredis|bullmq)/',
      },
    },
    {
      name: 'foundation-no-services',
      severity: 'warn',
      from: {
        path: foundationPaths,
      },
      to: {
        path: bridgeSrc,
        pathNot: corePaths + '|' + foundationPaths,
      },
    },
    {
      name: 'features-no-workflows',
      severity: 'warn',
      from: {
        path: tierPaths('features'),
      },
      to: {
        path: workflowPaths,
      },
    },
    {
      name: 'nothing-imports-app',
      severity: 'warn',
      from: {
        path: [corePaths, foundationPaths, tierPaths('features'), workflowPaths].join('|'),
      },
      to: {
        path: appPaths,
      },
    },
    {
      name: 'packages-not-apps',
      severity: 'warn',
      from: {
        path: '^packages/',
      },
      to: {
        path: '^apps/',
      },
    },
    {
      name: 'foundation-no-nest',
      severity: 'warn',
      from: {
        path: foundationPaths,
      },
      to: {
        path: '^(@nestjs/|node_modules/@nestjs/)',
      },
    },
  ],
  options: {
    tsConfig: {
      fileName: path.resolve(__dirname, 'apps/zctrl/tsconfig.json'),
    },
    exclude: {
      path: 'node_modules/|__test__/|\\.(spec|test)\\.ts$',
    },
  },
};
