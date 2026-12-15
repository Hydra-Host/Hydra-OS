// viewerAudienceFacts on each shape of the host-context answer: none, an older hub, and a hub with the audience facts.
import { describe, expect, it } from 'vitest';

import { viewerAudienceFacts } from '../plugin-host-context-query';

describe('viewerAudienceFacts', () => {
  it('closes each fact for no answer', () => {
    expect(viewerAudienceFacts(undefined)).toEqual({ isOperatorAudience: false, isStaff: false });
  });

  it('reads the answer of an older hub', () => {
    expect(viewerAudienceFacts({ isInstanceOperator: true })).toEqual({ isOperatorAudience: true, isStaff: false });
    expect(viewerAudienceFacts({ isInstanceOperator: false })).toEqual({ isOperatorAudience: false, isStaff: false });
  });

  it('reads the three fields', () => {
    expect(viewerAudienceFacts({ isInstanceOperator: false, isOperatorAudience: true, isStaff: true })).toEqual({
      isOperatorAudience: true,
      isStaff: true,
    });
    expect(viewerAudienceFacts({ isInstanceOperator: true, isOperatorAudience: true, isStaff: false })).toEqual({
      isOperatorAudience: true,
      isStaff: false,
    });
  });

  it.each([
    '{"isInstanceOperator":false,"isOperatorAudience":"false","isStaff":false}',
    '{"isInstanceOperator":false,"isOperatorAudience":1,"isStaff":false}',
    '{"isInstanceOperator":true,"isOperatorAudience":null,"isStaff":false}',
    '{"isInstanceOperator":1}',
  ])('closes the operator audience for the answer %s, which holds no real boolean for it', (body) => {
    expect(viewerAudienceFacts(JSON.parse(body))).toEqual({ isOperatorAudience: false, isStaff: false });
  });

  it.each([
    '{"isInstanceOperator":false,"isOperatorAudience":false,"isStaff":"true"}',
    '{"isInstanceOperator":false,"isOperatorAudience":false,"isStaff":1}',
    '{"isInstanceOperator":false,"isStaff":1}',
  ])('closes staff for the answer %s, which holds no real boolean for it', (body) => {
    expect(viewerAudienceFacts(JSON.parse(body))).toEqual({ isOperatorAudience: false, isStaff: false });
  });

  it('reads the organization that the hub acts as', () => {
    expect(viewerAudienceFacts({ isInstanceOperator: false, organizationId: 'org-staff' }).organizationId).toBe(
      'org-staff',
    );
  });

  it.each([
    '{"isInstanceOperator":false}',
    '{"isInstanceOperator":false,"organizationId":""}',
    '{"isInstanceOperator":false,"organizationId":7}',
  ])('names no organization for the answer %s', (body) => {
    expect(viewerAudienceFacts(JSON.parse(body)).organizationId).toBeUndefined();
  });
});
