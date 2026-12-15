import { describe, expect, it } from 'vitest';
import { hasTemplate, readTemplate } from './env-template-test-helpers';

// A blanket firewall allow must come only from an operator-set Vault key: no key, no line.
describe.skipIf(!hasTemplate('brokkr.env.tpl'))('brokkr.env.tpl datacenter subnets', () => {
  it('renders HYDRA_DATACENTER_SUBNETS only when the datacenter-subnets Vault key is set', () => {
    expect(readTemplate('brokkr.env.tpl')).toMatch(
      /\{\{- with index \.Data\.data "datacenter-subnets" \}\}\nHYDRA_DATACENTER_SUBNETS=\{\{ \. \}\}\n\{\{- end \}\}/,
    );
  });
});
