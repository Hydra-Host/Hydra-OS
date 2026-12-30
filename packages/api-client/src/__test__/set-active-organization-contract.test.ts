import { describe, expect, it } from 'vitest';
import { contract } from '../contract/index';

describe('setActiveOrganization contract', () => {
  it('declares the answers the service returns', () => {
    expect(Object.keys(contract.setActiveOrganization.responses).sort()).toEqual(['200', '401', '404']);
  });
});
