import { describe, expect, it } from 'vitest';

import { activeDeploymentNicknames, deploymentNicknameKeys, resolveNicknameKeys } from '../device-display-names';

describe('deploymentNicknameKeys', () => {
  it('lowercases the trimmed name and its hostname slug', () => {
    expect(deploymentNicknameKeys('  Web_1 ')).toEqual({ exact: 'web_1', slug: 'web-1' });
    expect(deploymentNicknameKeys('MY-BOX')).toEqual({ exact: 'my-box', slug: null });
  });

  it.each([null, undefined, '', '   '])('has no keys for the blank nickname %j', (nickname) => {
    expect(deploymentNicknameKeys(nickname)).toBeNull();
  });
});

describe('activeDeploymentNicknames', () => {
  it('returns trimmed host-safe nicknames without duplicates', () => {
    expect(
      activeDeploymentNicknames([
        { nickname: '  my-box  ' },
        { nickname: 'MY-BOX' },
        { nickname: '' },
        { nickname: null },
        { nickname: undefined },
        { nickname: 'gpu"bad' },
      ]),
    ).toEqual({ exact: ['my-box'], slugs: ['gpu-bad'] });
  });

  it('keeps the hostname slug of a nickname apart from its exact name', () => {
    expect(activeDeploymentNicknames([{ nickname: 'Web_1' }])).toEqual({ exact: ['web_1'], slugs: ['web-1'] });
  });

  it('answers a nickname that is not host-safe by its slug only', () => {
    expect(activeDeploymentNicknames([{ nickname: 'My Box' }])).toEqual({ exact: [], slugs: ['my-box'] });
  });

  it('lists the slug of one nickname beside the exact name of another', () => {
    expect(activeDeploymentNicknames([{ nickname: 'My Box' }, { nickname: 'my-box' }])).toEqual({
      exact: ['my-box'],
      slugs: ['my-box'],
    });
  });
});

describe('resolveNicknameKeys', () => {
  const owner = (deviceId: string, exact: string[] = [], slugs: string[] = []) => ({ deviceId, exact, slugs });
  const devices = (resolution: ReturnType<typeof resolveNicknameKeys>, key: string) => [
    ...(resolution.devicesByKey.get(key) ?? []),
  ];

  it('addresses a device by each exact name and slug it holds', () => {
    const resolution = resolveNicknameKeys([owner('a', ['web_1'], ['web-1'])]);
    expect(devices(resolution, 'web_1')).toEqual(['a']);
    expect(devices(resolution, 'web-1')).toEqual(['a']);
    expect(resolution.ambiguous.size).toBe(0);
  });

  it('lets an exact name win over a slug derived from another device name', () => {
    const resolution = resolveNicknameKeys([owner('a', [], ['my-box']), owner('b', ['my-box'])]);
    expect(devices(resolution, 'my-box')).toEqual(['b']);
    expect(resolution.ambiguous.has('my-box')).toBe(false);
  });

  it('keeps the exact winner whichever device is listed first', () => {
    const resolution = resolveNicknameKeys([owner('b', ['my-box']), owner('a', [], ['my-box'])]);
    expect(devices(resolution, 'my-box')).toEqual(['b']);
  });

  it('marks a key ambiguous when several devices hold it at the winning rank', () => {
    const exactTwice = resolveNicknameKeys([owner('a', ['web']), owner('b', ['web'])]);
    expect(devices(exactTwice, 'web').sort()).toEqual(['a', 'b']);
    expect(exactTwice.ambiguous.has('web')).toBe(true);

    const slugTwice = resolveNicknameKeys([owner('a', [], ['my-box']), owner('b', [], ['my-box'])]);
    expect(slugTwice.ambiguous.has('my-box')).toBe(true);
  });

  it('does not make a device ambiguous with itself', () => {
    const resolution = resolveNicknameKeys([owner('a', ['my-box'], ['my-box'])]);
    expect(devices(resolution, 'my-box')).toEqual(['a']);
    expect(resolution.ambiguous.size).toBe(0);
  });

  it('knows no key for an unnamed device', () => {
    expect(resolveNicknameKeys([owner('a')]).devicesByKey.size).toBe(0);
  });
});
