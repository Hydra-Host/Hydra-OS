// Proves the shared refusal helper throws the 400 with the hub wording, and accepts when the host gives no policy.
import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { assertEmailAddressAllowed } from '../nest';
import { EMAIL_ADDRESS_NOT_ALLOWED_MESSAGE } from '../plugin-email-address-policy';

describe('assertEmailAddressAllowed', () => {
  it('throws a 400 with the refusal wording when the policy refuses', async () => {
    const check = vi.fn().mockResolvedValue(false);

    const error: unknown = await assertEmailAddressAllowed({ check }, 'a@b.example').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error).toMatchObject({ message: EMAIL_ADDRESS_NOT_ALLOWED_MESSAGE });
    expect(check).toHaveBeenCalledWith('a@b.example');
  });

  it('accepts an address the policy accepts', async () => {
    await expect(assertEmailAddressAllowed({ check: vi.fn().mockResolvedValue(true) }, 'a@b.example')).resolves.toBeUndefined();
  });

  it('accepts every address when the host provides no policy', async () => {
    await expect(assertEmailAddressAllowed(undefined, 'a@b.example')).resolves.toBeUndefined();
  });
});
