// Proves which request values the Redfish log scrub treats as secrets and how it masks them in a line.
import { describe, expect, it } from 'vitest';

import { maskSecretValues, sensitiveValues } from '../redact.js';

describe('sensitiveValues', () => {
  it('collects every string under a sensitive key at any depth and nothing else', () => {
    const body = {
      UserName: 'root',
      Password: 'Top-Pw-1',
      PasswordChangeRequired: false,
      Oem: { Vendor: [{ NewPassword: 'Nested-Pw-2' }, { Secret: { Parts: ['Part-A-3', 7, null] } }] },
    };

    expect(sensitiveValues(body)).toEqual(['Top-Pw-1', 'Nested-Pw-2', 'Part-A-3']);
  });
});

describe('maskSecretValues', () => {
  it('masks every occurrence of each secret', () => {
    expect(maskSecretValues("value 'Top-Pw-1' and Top-Pw-1 again, then Nested-Pw-2", ['Top-Pw-1', 'Nested-Pw-2'])).toBe(
      "value '********' and ******** again, then ********",
    );
  });

  it('masks the longer of two overlapping secrets whole', () => {
    expect(maskSecretValues('got Top-Pw-1-extended', ['Top-Pw-1', 'Top-Pw-1-extended'])).toBe('got ********');
  });

  it('leaves a line readable when the secret is too short to be a safe needle', () => {
    expect(maskSecretValues('the BMC is not licensed', ['', 'is', 'BMC'])).toBe('the BMC is not licensed');
  });
});
