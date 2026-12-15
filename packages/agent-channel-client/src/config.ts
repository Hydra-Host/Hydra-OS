import { load as parseYaml } from 'js-yaml';
import { accessSync, constants as fsConstants, readFileSync } from 'node:fs';

import { AgentConfig } from '@repo/zctrl-agent-protocol';

export { AgentConfig, DEFAULT_RPC_DEADLINE_MS } from '@repo/zctrl-agent-protocol';

export const DEFAULT_AGENT_CREDENTIAL_PATH = '/run/brokkr/agent-credential';

export function loadConfig(path: string): AgentConfig {
  const raw = readFileSync(path, 'utf8');
  const parsed = parseYaml(raw);
  const config = AgentConfig.parse(parsed);
  assertServerTrustMaterialReadable(config);
  return config;
}

function assertServerTrustMaterialReadable(config: AgentConfig): void {
  if (!config.tls.reject_unauthorized) return;
  if (!config.tls.ca_bundle_path) return;

  try {
    accessSync(config.tls.ca_bundle_path, fsConstants.R_OK);
  } catch {
    throw new Error(
      `Zone controller TLS CA bundle unreadable (set tls.reject_unauthorized=false to opt out): ca_bundle_path=${config.tls.ca_bundle_path}`,
    );
  }
}
