import { BMC_STACK_IDS } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { EMPTY_IDENTITY_DOCUMENTS } from '../identity-documents';
import { IDENTITY_RULES } from '../identity-rules';
import { documentsOf, IDENTITY_VECTORS, onlyRule } from '../identity-vectors.fixture';
import { decideStack } from '../resolve-identity';

describe('identity rules', () => {
  it.for(IDENTITY_VECTORS)('$name matches only its own rule', async ({ tree, expected }) => {
    const documents = await documentsOf(tree);
    const matching = BMC_STACK_IDS.filter((stack) => decideStack(documents, onlyRule(stack)).kind === 'resolved');

    expect(matching).toEqual([expected.stack]);
  });

  it.for(IDENTITY_VECTORS)('$name decides its stack without the System document', async ({ tree, expected }) => {
    const documents = { ...(await documentsOf(tree)), system: EMPTY_IDENTITY_DOCUMENTS.system };
    const decision = decideStack(documents, (stack) => IDENTITY_RULES[stack]);

    expect(decision.kind === 'resolved' ? decision.match.stack : decision.warning).toBe(expected.stack);
  });

  it('defines a rule with at least one required signal for every stack', () => {
    for (const stack of BMC_STACK_IDS) {
      expect(IDENTITY_RULES[stack]).toBeDefined();
      expect(IDENTITY_RULES[stack].requires.length).toBeGreaterThan(0);
    }
  });
});
