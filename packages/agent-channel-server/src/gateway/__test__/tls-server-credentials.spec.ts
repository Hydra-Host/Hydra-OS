import type { ServerCredentials } from '@grpc/grpc-js';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_GRPC_SERVER_OPTIONS, type GrpcServerCredentialsLike } from '../grpc-server.service';
import { GrpcTransportFactoryImpl, type GrpcRuntimeBindings } from '../grpc-transport.factory';
import { ReloadableTlsServerCredentials, type TlsKeyCertPem } from '../tls-server-credentials';

const pair = (tag: string): TlsKeyCertPem => ({ key: Buffer.from(`key-${tag}`), cert: Buffer.from(`cert-${tag}`) });

// The credential class reaches grpc-js through its protected watcher API; this is the call grpc-js's server makes.
type Watchable = {
  _addWatcher(w: (o: unknown) => void): void;
  _removeWatcher(w: (o: unknown) => void): void;
  _getSecureContextOptions(): unknown;
};
const watchable = (c: ReloadableTlsServerCredentials) => c as unknown as Watchable;

describe('ReloadableTlsServerCredentials', () => {
  const noValidate = { validate: () => undefined };

  it('is secure, requests no client certificate, and starts with the initial pair', () => {
    const creds = new ReloadableTlsServerCredentials(pair('a'), noValidate);
    const c = creds as unknown as ServerCredentials;
    expect(c._isSecure()).toBe(true);
    expect(c._getConstructorOptions()).toMatchObject({ requestCert: false, minVersion: 'TLSv1.2' });
    expect(c._getSecureContextOptions()).toEqual({ key: pair('a').key, cert: pair('a').cert, minVersion: 'TLSv1.2' });
  });

  it('tells every watcher the new pair on reload, and not a removed watcher', () => {
    const creds = new ReloadableTlsServerCredentials(pair('a'), noValidate);
    const first = vi.fn();
    const second = vi.fn();
    watchable(creds)._addWatcher(first);
    watchable(creds)._addWatcher(second);
    watchable(creds)._removeWatcher(second);

    creds.reload(pair('b'));

    expect(first).toHaveBeenCalledWith({ key: pair('b').key, cert: pair('b').cert, minVersion: 'TLSv1.2' });
    expect(second).not.toHaveBeenCalled();
    expect(watchable(creds)._getSecureContextOptions()).toEqual({
      key: pair('b').key,
      cert: pair('b').cert,
      minVersion: 'TLSv1.2',
    });
    expect(creds.reloadCount).toBe(1);
  });

  it('keeps the TLS 1.2 floor in the secure context of every reload, not only the first', () => {
    const creds = new ReloadableTlsServerCredentials(pair('a'), noValidate);
    const watcher = vi.fn();
    watchable(creds)._addWatcher(watcher);

    creds.reload(pair('b'));
    creds.reload(pair('c'));

    expect(watcher).toHaveBeenCalledTimes(2);
    for (const [options] of watcher.mock.calls) expect(options).toMatchObject({ minVersion: 'TLSv1.2' });
    expect(watchable(creds)._getSecureContextOptions()).toMatchObject({ minVersion: 'TLSv1.2' });
  });

  it('keeps the working pair, and tells no watcher, when the new pair does not validate', () => {
    const validate = vi.fn((candidate: TlsKeyCertPem) => {
      if (candidate.cert.toString() === 'cert-bad') throw new Error('key values mismatch');
    });
    const creds = new ReloadableTlsServerCredentials(pair('a'), { validate });
    const watcher = vi.fn();
    watchable(creds)._addWatcher(watcher);

    expect(() => creds.reload(pair('bad'))).toThrow('key values mismatch');

    expect(watcher).not.toHaveBeenCalled();
    expect(watchable(creds)._getSecureContextOptions()).toEqual({
      key: pair('a').key,
      cert: pair('a').cert,
      minVersion: 'TLSv1.2',
    });
    expect(creds.reloadCount).toBe(0);
  });

  it('refuses an initial pair that does not load', () => {
    expect(
      () =>
        new ReloadableTlsServerCredentials(pair('bad'), {
          validate: () => {
            throw new Error('no start key');
          },
        }),
    ).toThrow('no start key');
  });

  it('with the default validation, refuses a pair OpenSSL cannot parse', () => {
    expect(() => new ReloadableTlsServerCredentials({ key: Buffer.from('nope'), cert: Buffer.from('nope') })).toThrow();
  });

  it('equals itself only, so grpc-js never merges two listeners onto one set of credentials', () => {
    const a = new ReloadableTlsServerCredentials(pair('a'), noValidate);
    const b = new ReloadableTlsServerCredentials(pair('a'), noValidate);
    expect(a._equals(a as unknown as ServerCredentials)).toBe(true);
    expect(a._equals(b as unknown as ServerCredentials)).toBe(false);
  });
});

describe('GrpcTransportFactoryImpl credentials', () => {
  function bindings() {
    const bound: GrpcServerCredentialsLike[] = [];
    const insecure: GrpcServerCredentialsLike = { _credentials: true };
    const runtime: GrpcRuntimeBindings = {
      buildServer: () => ({
        addService: () => undefined,
        bindAsync: (_addr, creds, cb) => {
          bound.push(creds);
          cb(null, 50051);
        },
        createConnectionInjector: () => ({ injectConnection: () => undefined }),
        tryShutdown: (cb) => cb(null),
        forceShutdown: () => undefined,
      }),
      insecureCreds: () => insecure,
      loadServiceDefinition: () => ({}),
      makeError: (code, details) => Object.assign(new Error(details), { code, details }),
    };
    return { bound, insecure, runtime };
  }
  const args = {
    bindHost: '127.0.0.1',
    port: 50051,
    options: DEFAULT_GRPC_SERVER_OPTIONS,
    interceptors: [],
    servicer: {} as never,
  };

  it('binds with the given credentials', async () => {
    const { bound, runtime } = bindings();
    const creds: GrpcServerCredentialsLike = { _credentials: true };
    await new GrpcTransportFactoryImpl({ bindings: runtime }).startServer({ ...args, credentials: creds });
    expect(bound).toEqual([creds]);
    expect(bound[0]).toBe(creds);
  });

  it('binds plaintext h2c when no credentials are given: the behaviour before TLS', async () => {
    const { bound, insecure, runtime } = bindings();
    await new GrpcTransportFactoryImpl({ bindings: runtime }).startServer(args);
    expect(bound[0]).toBe(insecure);
  });
});
