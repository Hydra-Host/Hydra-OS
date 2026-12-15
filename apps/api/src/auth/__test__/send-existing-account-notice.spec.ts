import { buildSendExistingAccountNotice } from 'src/auth/auth-client.module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const enqueue = vi.fn();
const send = buildSendExistingAccountNotice({ enqueue });

beforeEach(() => {
  enqueue.mockReset().mockResolvedValue(undefined);
});

describe('buildSendExistingAccountNotice', () => {
  it('emails the stored address and greets the owner by first name', async () => {
    await send({ user: { email: 'ada@example.com', name: 'Ada Lovelace' } });

    expect(enqueue).toHaveBeenCalledWith({
      kind: 'existingAccountSignUp',
      email: 'ada@example.com',
      firstName: 'Ada',
    });
  });

  it('falls back to a generic greeting when the account has no name', async () => {
    await send({ user: { email: 'ada@example.com', name: '' } });

    expect(enqueue).toHaveBeenCalledWith({
      kind: 'existingAccountSignUp',
      email: 'ada@example.com',
      firstName: 'there',
    });
  });
});
