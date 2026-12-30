'use strict';

const { resolve } = require('node:path');

const { scanZctrlFiles } = require('./tiers.cjs');

const SRC = resolve(__dirname, '../src');
const MESSAGE = 'Core files must not access process.env directly. Inject configuration instead.';

let coreFiles;

function isCore(filename) {
  coreFiles ??= new Set(
    scanZctrlFiles({ skipUnclassified: true })
      .filter((file) => file.category === 'core')
      .map((file) => resolve(SRC, file.path)),
  );
  return coreFiles.has(filename);
}

const noProcessEnv = {
  meta: { type: 'problem' },
  create(context) {
    if (!isCore(context.filename)) return {};
    return {
      'MemberExpression[object.name="process"]'(node) {
        const name = node.computed ? node.property.value : node.property.name;
        if (name === 'env') context.report({ node, message: MESSAGE });
      },
    };
  },
};

module.exports = {
  meta: { name: 'zctrl-core' },
  rules: { 'no-process-env': noProcessEnv },
};
