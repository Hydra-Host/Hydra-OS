import { describe, expect, it } from 'vitest';

import {
  classifyMessageId,
  classifyRedfishError,
  primaryMessageClass,
  REDFISH_MESSAGE_CLASSES,
  type RedfishMessageClass,
} from '../message-class.js';

const CORPUS_SEED_VECTOR: readonly (readonly [string, RedfishMessageClass])[] = [
  ['Base.0.10.ResourceMissingAtURI', 'notFound'],
  ['Base.1.0.0.ActionNotSupported', 'methodNotAllowed'],
  ['Base.1.0.0.ResourceMissingAtURI', 'notFound'],
  ['Base.1.10.InvalidIndex', 'invalidRequest'],
  ['Base.1.10.InvalidObject', 'invalidRequest'],
  ['Base.1.10.ServiceTemporarilyUnavailable', 'serviceUnavailable'],
  ['Base.1.11.0.ResourceNotFound', 'notFound'],
  ['Base.1.12.ResourceMissingAtURI', 'notFound'],
  ['Base.1.15.0.OperationNotAllowed', 'methodNotAllowed'],
  ['Base.1.16.0.OperationNotAllowed', 'methodNotAllowed'],
  ['Base.1.18.1.InternalError', 'internal'],
  ['Base.1.18.1.OperationNotAllowed', 'methodNotAllowed'],
  ['Base.1.18.1.ResourceNotFound', 'notFound'],
  ['Base.1.5.0.GeneralError', 'internal'],
  ['Base.1.5.ResourceMissingAtURI', 'notFound'],
  ['Base.1.8.ResourceMissingAtURI', 'notFound'],
  ['Base.v1_10_3.GeneralError', 'internal'],
  ['Base.v1_4_0.InvalidIndex', 'invalidRequest'],
  ['Base.v1_4_0.OemLicenseNotPassed', 'licenseGated'],
  ['ExtendedError.1.2.BadActionRequestMethod', 'methodNotAllowed'],
  ['HttpStatus.1.0.0.MethodNotAllowed', 'methodNotAllowed'],
  ['HttpStatus.1.0.MethodNotAllowed', 'methodNotAllowed'],
  ['IDRAC.2.9.LIC501', 'licenseGated'],
  ['IDRAC.2.9.SYS402', 'methodNotAllowed'],
  ['IDRAC.2.9.SYS403', 'notFound'],
  ['Security.1.0.InsufficientPrivilege', 'authorization'],
];

describe('classifyMessageId', () => {
  it.each(CORPUS_SEED_VECTOR)('maps corpus MessageId %s to %s', (messageId, messageClass) => {
    expect(classifyMessageId(messageId)).toBe(messageClass);
  });

  it('maps every seed MessageId to exactly one known class', () => {
    for (const [messageId] of CORPUS_SEED_VECTOR) {
      expect(
        REDFISH_MESSAGE_CLASSES.filter((messageClass) => classifyMessageId(messageId) === messageClass),
      ).toHaveLength(1);
    }
  });

  it('leaves no seed MessageId unclassified', () => {
    expect(CORPUS_SEED_VECTOR.filter(([messageId]) => classifyMessageId(messageId) === 'unclassified')).toEqual([]);
  });

  it.each(['Base.1.18.ResetRequired', 'Acme.1.0.SomethingNew', 'Foo.1.0.constructor', 'Foo.1.0.toString', ''])(
    'maps the unknown MessageId %j to unclassified',
    (messageId) => {
      expect(classifyMessageId(messageId)).toBe('unclassified');
    },
  );

  it('matches DMTF keys under any registry and OEM codes only under their own registry', () => {
    expect(classifyMessageId('SMC.1.0.OemLicenseNotPassed')).toBe('licenseGated');
    expect(classifyMessageId('Base.1.0:ResourceMissingAtURI')).toBe('notFound');
    expect(classifyMessageId('Acme.1.0.SYS402')).toBe('unclassified');
  });

  it.each(['SMC.1.0.OemLicenseNotPassed', 'Base.v1_4_0.OemLicenseNotPassed', 'Acme.1.0.LicenseNotPassed'])(
    'maps the license-not-passed MessageId %s to licenseGated',
    (messageId) => {
      expect(classifyMessageId(messageId)).toBe('licenseGated');
    },
  );
});

describe('primaryMessageClass', () => {
  it('takes the first message that classifies', () => {
    expect(primaryMessageClass(['Base.1.18.ResetRequired', 'IDRAC.2.9.SYS403', 'Base.1.12.ResourceMissingAtURI'])).toBe(
      'notFound',
    );
  });

  it('is unclassified for no messages', () => {
    expect(primaryMessageClass([])).toBe('unclassified');
  });
});

describe('classifyRedfishError', () => {
  it('reads every message of the error list before error.code', () => {
    expect(
      classifyRedfishError({
        error: {
          '@Message.ExtendedInfo': [{ MessageId: 'Base.v1_4_0.OemLicenseNotPassed', Message: 'Not licensed' }],
          code: 'Base.v1_4_0.GeneralError',
        },
      }),
    ).toEqual({ messageIds: ['Base.v1_4_0.OemLicenseNotPassed'], messageClass: 'licenseGated' });
  });

  it('falls back to error.code when the list is empty', () => {
    expect(classifyRedfishError({ error: { '@Message.ExtendedInfo': [], code: 'Base.v1_10_3.GeneralError' } })).toEqual(
      { messageIds: ['Base.v1_10_3.GeneralError'], messageClass: 'internal' },
    );
  });

  it('reads the top-level list of a body without an error object', () => {
    expect(classifyRedfishError({ '@Message.ExtendedInfo': [{ MessageId: 'Base.1.8.ResourceNotFound' }] })).toEqual({
      messageIds: ['Base.1.8.ResourceNotFound'],
      messageClass: 'notFound',
    });
  });

  it('leaves a body with neither a message nor a code unclassified', () => {
    expect(classifyRedfishError({ code: 1378, error: 'Session Not Found' })).toEqual({
      messageIds: [],
      messageClass: 'unclassified',
    });
    expect(classifyRedfishError('not a body')).toEqual({ messageIds: [], messageClass: 'unclassified' });
  });
});
