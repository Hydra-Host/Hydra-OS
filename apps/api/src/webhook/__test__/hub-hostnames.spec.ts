// proves which endpoint host names count as a host name of the hub, from a plain env record
import { describe, expect, it } from 'vitest';
import { hubHostnames, isHubHostname } from '../hub-hostnames';

const env = {
  BASE_URL: 'https://api.hub.example',
  WEB_BASE_URL: 'https://app.hub.example',
  STAFF_BASE_URL: 'https://staff.hub.example',
};

describe('isHubHostname', () => {
  it.each([
    'https://api.hub.example/x',
    'https://APP.hub.example:8443/x',
    'https://staff.hub.example./x',
    'https://x@api.hub.example/x',
  ])('refuses %s', (endpoint) => {
    expect(isHubHostname(endpoint, env)).toBe(true);
  });

  it.each([
    'https://hooks.customer.example/x',
    'https://api.hub.example@hooks.customer.example/x',
    'not a url',
  ])('allows %s', (endpoint) => {
    expect(isHubHostname(endpoint, env)).toBe(false);
  });

  it.each([{}, { BASE_URL: 'nope' }])('refuses nothing for the env %j', (emptyEnv) => {
    expect(isHubHostname('https://api.hub.example/x', emptyEnv)).toBe(false);
    expect(isHubHostname('https://app.hub.example/x', emptyEnv)).toBe(false);
    expect(isHubHostname('https://staff.hub.example/x', emptyEnv)).toBe(false);
  });

  it('reads PHONE_HOME_BASE_URL', () => {
    expect(isHubHostname('https://ph.hub.example/x', { PHONE_HOME_BASE_URL: 'https://ph.hub.example' })).toBe(true);
  });

  it('reads each entry of BETTER_AUTH_TRUSTED_ORIGINS and skips a wildcard entry', () => {
    const trusted = {
      BETTER_AUTH_TRUSTED_ORIGINS: 'https://a.hub.example, https://b.hub.example,https://*.hub.example',
    };
    expect(isHubHostname('https://a.hub.example/x', trusted)).toBe(true);
    expect(isHubHostname('https://b.hub.example/x', trusted)).toBe(true);
    expect(hubHostnames(trusted)).toEqual(new Set(['a.hub.example', 'b.hub.example']));
  });

  it('compares a punycode endpoint with a unicode name', () => {
    expect(isHubHostname('https://xn--bcher-kva.hub.example/x', { BASE_URL: 'https://bücher.hub.example' })).toBe(
      true,
    );
  });
});
