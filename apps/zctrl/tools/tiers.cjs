'use strict';

// Directories containing workflows
const S =
  '(agent-revoke|benchmarks|inference-benchmarks|collection|commission|deprovision|device-health-check|enrich-via-pxe|gpu-validation|network-scan|power-ops|provision|redfish-workflow|secret-reveal|sol-workflow)';

// Zone controller architecture tier map
const T = {
  core: [
    '^constants\\.ts$',
    '^core/lifecycle\\.port\\.ts$',
    '\\.schema\\.ts$',
    '^monitoring/(ssrf-ipv4-ranges|prometheus/scrape-target-ranges)\\.ts$',
    '^common/(error-utils|bmc\\.types|async/(run-exclusive|abortable)|redis/(redis-(keys|handle-label)|hub-wire-keys)|middleware/client-ip)\\.ts$',
    '^saga-framework/(dispatch-payload|hydraos-live-skip|state\\.service|(saga|plan|state)\\.types)\\.ts$',
    '^bullmq/(results\\.payloads|redact|saga-payload-validate|job-id|seal-outbound-payload|zctrl-local-sig)\\.ts$',
    '^device-record/(identifier-kinds|atom/atom-envelope)\\.ts$',
    '^lifecycle-deploy/curtin/',
    '^agent/(dispatch/(dispatch-envelope|protobuf-codec|grpc\\.exceptions)|result-publisher/result-publisher\\.keys|upgrade/upgrade-payload)\\.ts$',
    '^auth/agent-token-codec\\.ts$',
    '^dns/dns-config-source\\.port\\.ts$',
    '^zone-crypto/(device-secret-open|auth-dh\\.types|sealed-envelope\\.types)\\.ts$',
    '^dhcp/(protocol|dhcp-options|dhcp-option-encoders|subnet|dhcp-pool-validation|pxe-decision|hostname|dhcp\\.config|l2/frame|lease-store/lease-(record|store))\\.ts$',
    '^dns/(protocol|tcp-framing|interfaces|dns-label)\\.ts$',
    '^wire/index\\.ts$',
  ],
  app: [
    '^(main|dev|app\\.module|plugins\\.config)\\.ts$',
    '^(composition|startup|diagnostics|zctrl-status|docs|admin)/',
    '\\.(controller|middleware|filter)\\.ts$',
    '^(initrd/initrd|ipxe/ipxe|download/(grub|discovery)|monitoring/(?!icmp/icmp-service\\.module\\.ts$)(snmp|redfish|icmp|device-sensors|prometheus|ipmi|credentials)/[a-z-]+|agent/gateway/gateway)\\.module\\.ts$',
    '^agent/gateway/grpc-(server\\.service|transport\\.factory)\\.ts$',
  ],
  workflows: [
    '^' + S + '/',
    '/steps/',
    '\\.workflow\\.ts$',
    '^(oob/oob|lifecycle-deploy/lifecycle-deploy|hydraos-live/hydraos-live|sync/sync)\\.module\\.ts$',
    '^boot-watch/boot-watch\\.module\\.ts$',
  ],
  svc: [
    '\\.module\\.ts$',
    '^logger/logger\\.provider\\.ts$',
    '^common/(redis/redis\\.service|job-id\\.service|file-serve\\.service)\\.ts$',
    '^(dhcp/(dhcp-manager\\.service|dhcp-config-reader\\.service|dhcp-atom-mapper|dhcp-atom-planner|dhcp-manager-deps|dhcp-manager-engine)|dns/(dns-config-reader\\.service|dns-serve-interfaces)|tftp/tftp-manager\\.service)\\.ts$',
  ],
  foundation: [
    '\\.config\\.ts$',
    '^(core|logger|common|redfish|ssh|snmp|telemetry|dhcp|dns|tftp|saga-framework|oob/ipmi)/',
    '^crons/cron-(base|registry|supervisor\\.service)\\.ts$',
    '^bullmq/(lock-wait|saga-lock|bullmq\\.types|collector-cache-split)\\.ts$',
    '^device-record/atom/atom-fetcher\\.ts$',
    '^zctrl-network/self-network\\.ts$',
    '^agent/servicer/peer-parse\\.ts$',
  ],
  features: [
    '^(agent|auth|auto-collection|boot-watch|zctrl-network|hydraos-live|bullmq|crons|device-record|devices|download|initrd|ipxe|job-logs|leader-election|lifecycle-deploy|monitoring|oob|plugin-host|serial-port-probe|sync|vrrp|zone-crypto)/',
  ],
};

const tier = (filePath) => {
  for (const [name, patterns] of Object.entries(T)) {
    if (patterns.some((pattern) => new RegExp(pattern).test(filePath))) {
      return name === 'svc' ? 'features' : name;
    }
  }

  throw new Error(`Unclassified zone controller file: ${filePath}`);
};
function scanZctrlFiles({ skipUnclassified = false } = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = path.resolve(__dirname, '../src');
  const files = [];

  function scan(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        if (entry.name !== '__test__') scan(fullPath);
        continue;
      }

      if (!entry.name.endsWith('.ts') || /\.(spec|test|d)\.ts$/.test(entry.name)) {
        continue;
      }

      const relativePath = path.relative(src, fullPath).split(path.sep).join('/');

      let category;

      try {
        category = tier(relativePath);
      } catch (error) {
        if (!skipUnclassified || !error.message?.startsWith('Unclassified zone controller file:')) {
          throw error;
        }
        continue;
      }

      files.push({
        path: relativePath,
        category,
      });
    }
  }

  scan(src);
  return files;
}
// Modules behind wire/index.ts: outside its own directory, a caller imports them through the seam.
const WIRE_MEMBERS = [
  'common/redis/hub-wire-keys.ts',
  'device-record/atom/atom-envelope.ts',
  'dhcp/dhcp-atom-value.schema.ts',
  'dhcp/lease-store/lease-record.ts',
  'dhcp/lease-store/lease-record.schema.ts',
  'dns/dns-atom-value.schema.ts',
];
// Export the tier map and classifier for dependency-cruiser.
module.exports = { T, tier, scanZctrlFiles, WIRE_MEMBERS };
// Run the scanner only when this file is executed directly.
if (require.main === module) {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = path.resolve(__dirname, '../src');

  const files = scanZctrlFiles();

  const PUBLIC_TIERS = ['core', 'foundation', 'features', 'workflows', 'app'];

  if (Object.keys(T).some((name) => name !== 'svc' && !PUBLIC_TIERS.includes(name))) {
    throw new Error('Tier map contains an unknown architectural tier');
  }

  const rank = Object.fromEntries(PUBLIC_TIERS.map((name, index) => [name, index]));

  const counts = Object.fromEntries(Object.keys(rank).map((name) => [name, 0]));

  for (const file of files) {
    counts[file.category]++;
  }

  console.log('Zone controller tier classification:');
  console.table(counts);
  // Find relative imports that cross architectural tier boundaries.
  const importPattern =
    /(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]|(?:import|require)\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

  const upwardImports = [];

  for (const file of files) {
    const absolutePath = path.join(src, file.path);
    const content = fs.readFileSync(absolutePath, 'utf8');

    importPattern.lastIndex = 0;

    for (const match of content.matchAll(importPattern)) {
      const importedPath = match[1] || match[2];

      let target = path
        .relative(src, path.resolve(path.dirname(absolutePath), importedPath))
        .split(path.sep)
        .join('/');

      if (target.startsWith('..')) continue;

      target = target.replace(/\.js$/, '');

      if (!target.endsWith('.ts')) {
        target += fs.existsSync(path.join(src, target + '.ts')) ? '.ts' : '/index.ts';
      }

      // Skip unresolved imports; dependency-cruiser handles full dependency analysis.
      if (!fs.existsSync(path.join(src, target))) continue;

      const targetTier = tier(target);

      if (rank[targetTier] > rank[file.category]) {
        const line = content.slice(0, match.index).split('\n').length;

        upwardImports.push(`${file.path}:${line} [${file.category}] -> ${target} [${targetTier}]`);
      }
    }
  }

  console.log(`Upward import sites: ${upwardImports.length}`);

  for (const dependency of upwardImports.sort()) {
    console.log(dependency);
  }
}
