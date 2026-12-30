import { describe, expect, it } from 'vitest';

import { bmcMessages, extendedInfoMessages, messageKey, redfishMessageSchema } from '../message.js';

describe('redfishMessageSchema', () => {
  it('accepts a message that carries only a MessageId', () => {
    expect(redfishMessageSchema.parse({ MessageId: 'Base.1.18.ResetRequired' })).toEqual({
      MessageId: 'Base.1.18.ResetRequired',
    });
  });

  it('reads the iLO 4 MessageID spelling as MessageId', () => {
    const parsed = redfishMessageSchema.parse({
      MessageArgs: ['/redfish/v1/Managers/1/Actions/Manager.Reset'],
      MessageID: 'Base.0.10.ResourceMissingAtURI',
    });
    expect(parsed.MessageId).toBe('Base.0.10.ResourceMissingAtURI');
    expect(parsed.MessageArgs).toEqual(['/redfish/v1/Managers/1/Actions/Manager.Reset']);
  });

  it('keeps the MessageId when both spellings are present', () => {
    expect(redfishMessageSchema.parse({ MessageId: 'Base.1.8.Success', MessageID: 'Other.1.0.Key' }).MessageId).toBe(
      'Base.1.8.Success',
    );
  });

  it('rejects a message without any MessageId', () => {
    expect(redfishMessageSchema.safeParse({ Message: 'no id' }).success).toBe(false);
    expect(redfishMessageSchema.safeParse({ MessageId: '' }).success).toBe(false);
    expect(redfishMessageSchema.safeParse('Base.1.8.Success').success).toBe(false);
  });

  it('drops an optional field whose type is wrong instead of rejecting the message', () => {
    expect(redfishMessageSchema.parse({ MessageId: 'Base.1.8.Success', Message: 7, Resolution: null })).toEqual({
      MessageId: 'Base.1.8.Success',
    });
  });
});

describe('extendedInfoMessages', () => {
  it('keeps the parseable entries of a list in order', () => {
    expect(
      extendedInfoMessages([{ MessageId: 'A.1.0.First' }, { Message: 'no id' }, 3, { MessageID: 'B.1.0.Second' }]).map(
        (message) => message.MessageId,
      ),
    ).toEqual(['A.1.0.First', 'B.1.0.Second']);
  });

  it('reads anything that is not an array as no messages', () => {
    expect(extendedInfoMessages(undefined)).toEqual([]);
    expect(extendedInfoMessages({ MessageId: 'A.1.0.First' })).toEqual([]);
  });
});

describe('bmcMessages', () => {
  it('reads the top-level list and then the list inside error', () => {
    const body = {
      '@Message.ExtendedInfo': [{ MessageId: 'Base.1.8.Success' }],
      error: { '@Message.ExtendedInfo': [{ MessageId: 'Base.1.8.PropertyValueNotInList' }] },
    };
    expect(bmcMessages(body).map((message) => message.MessageId)).toEqual([
      'Base.1.8.Success',
      'Base.1.8.PropertyValueNotInList',
    ]);
  });

  it('returns no messages for a body that is not a record', () => {
    expect(bmcMessages(['Base.1.8.Success'])).toEqual([]);
    expect(bmcMessages('Session Not Found')).toEqual([]);
  });
});

describe('messageKey', () => {
  it.each([
    ['Base.1.12.ResourceMissingAtURI', 'Base', 'ResourceMissingAtURI'],
    ['Base.v1_4_0.OemLicenseNotPassed', 'Base', 'OemLicenseNotPassed'],
    ['IDRAC.2.9.SYS402', 'IDRAC', 'SYS402'],
    ['Base.1.0:PropertyNotWritable', 'Base', 'PropertyNotWritable'],
    ['GeneralError', 'GeneralError', 'GeneralError'],
  ])('splits %s into registry %s and key %s', (messageId, registry, key) => {
    expect(messageKey(messageId)).toEqual({ registry, key });
  });
});
