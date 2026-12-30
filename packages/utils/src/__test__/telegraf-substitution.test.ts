import { describe, expect, it } from 'vitest';

import { hasTelegrafSecretReference, hasTelegrafSubstitution } from '../telegraf-substitution';

describe('hasTelegrafSubstitution', () => {
  it.each(['${VAR}', 'a$b', '$', 'x@{store:secret}'])('flags %j', (value) => {
    expect(hasTelegrafSubstitution(value)).toBe(true);
  });

  it.each(['public', 'PDU-R12-A', 'a@b', 'a{b}'])('passes %j', (value) => {
    expect(hasTelegrafSubstitution(value)).toBe(false);
  });
});

describe('hasTelegrafSecretReference', () => {
  it.each(['x@{store:secret}', '@{'])('flags %j', (value) => {
    expect(hasTelegrafSecretReference(value)).toBe(true);
  });

  it.each(['pa$word', '${VAR}', 'a@b', 'a{b}'])('passes %j', (value) => {
    expect(hasTelegrafSecretReference(value)).toBe(false);
  });
});
