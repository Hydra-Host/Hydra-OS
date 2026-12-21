// proves the agent session integrity section of the README names the settings, defaults, reasons and states of the code
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SESSION_REFUSAL_REASONS, SESSION_TOKEN_STATES } from '@repo/agent-channel-server';
import { describe, expect, it } from 'vitest';

import { buildAgentAuthConfig } from '../agent-auth.config';

const APP_ROOT = join(__dirname, '..', '..', '..');
const README = readFileSync(join(APP_ROOT, 'README.md'), 'utf8');
const CONFIG_REFERENCE = readFileSync(
  join(APP_ROOT, '..', 'docs', 'content', 'self-host', 'configuration-reference.mdx'),
  'utf8',
);

const HEADING = '## Agent session integrity';
const section = (() => {
  const start = README.indexOf(HEADING);
  if (start === -1) return '';
  const next = README.indexOf('\n## ', start + HEADING.length);
  return README.slice(start, next === -1 ? undefined : next);
})();

const SETTINGS = [
  ['AGENT_AUTH_DEVICE_MAX_LIFETIME_S', 'deviceMaxLifetimeS'],
  ['AGENT_AUTH_SESSION_INTEGRITY_MODE', 'sessionIntegrityMode'],
  ['AGENT_AUTH_SESSION_RECHECK_S', 'sessionRecheckS'],
  ['AGENT_AUTH_ALLOW_UNBOUND_SESSIONS', 'allowUnboundSessions'],
] as const;

describe('agent session integrity documentation', () => {
  it('has the section', () => {
    expect(section).not.toBe('');
  });

  it.each(SETTINGS)('names %s with its default', (name, field) => {
    const row = section.split('\n').find((line) => line.includes(`\`${name}\``));
    expect(row).toBeDefined();
    expect(row).toContain(`\`${String(buildAgentAuthConfig({})[field])}\``);
  });

  it.each(SETTINGS)('lists %s in the configuration reference', (name) => {
    expect(CONFIG_REFERENCE).toContain(name);
  });

  it.each([...SESSION_REFUSAL_REASONS, ...SESSION_TOKEN_STATES])('names `%s`', (entry) => {
    expect(section).toContain(`\`${entry}\``);
  });

  it.each(['agent_revoke', 'device-agent:revoke', 'agent-token:revoked-at:'])('names `%s`', (entry) => {
    expect(section).toContain(`\`${entry}\``);
  });

  it('holds one mermaid block', () => {
    expect(section.match(/```mermaid/g)).toHaveLength(1);
  });
});
