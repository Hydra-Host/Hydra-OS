import { ServerCredentials } from '@grpc/grpc-js';
import * as tls from 'node:tls';

import type { GrpcServerCredentialsLike } from './grpc-server.service';

/** A PEM private key and certificate chain (leaf first). The key is held in memory only. */
export interface TlsKeyCertPem {
  readonly key: Buffer;
  readonly cert: Buffer;
}

/** The oldest protocol the listener accepts. */
const MIN_TLS_VERSION = 'TLSv1.2' as const;

// `setSecureContext` builds a NEW context from only what it is given, so the TLS floor goes in every replacement.
function secureContextOptions(pair: TlsKeyCertPem): { key: Buffer; cert: Buffer; minVersion: typeof MIN_TLS_VERSION } {
  return { key: pair.key, cert: pair.cert, minVersion: MIN_TLS_VERSION };
}

export interface ReloadableTlsServerCredentialsOptions {
  /** Proves a key and chain belong together before they go live; the default asks OpenSSL. Injectable for tests only. */
  readonly validate?: (pair: TlsKeyCertPem) => void;
}

// TLS credentials whose pair can be swapped live: new handshakes get it. reload() validates first, so a bad pair
// keeps the working one. No client certificate is requested; agents authenticate with the bearer token.
export class ReloadableTlsServerCredentials extends ServerCredentials {
  private readonly validate: (pair: TlsKeyCertPem) => void;
  private reloads = 0;

  constructor(initial: TlsKeyCertPem, options: ReloadableTlsServerCredentialsOptions = {}) {
    super({ requestCert: false, minVersion: MIN_TLS_VERSION }, secureContextOptions(initial));
    this.validate = options.validate ?? defaultValidate;
    this.validate(initial);
  }

  /** Swaps the served key and chain. Throws, and keeps the current ones, if the new pair does not load. */
  reload(next: TlsKeyCertPem): void {
    this.validate(next);
    this.updateSecureContextOptions(secureContextOptions(next));
    this.reloads += 1;
  }

  /** How many successful {@link reload} calls this instance has taken. */
  get reloadCount(): number {
    return this.reloads;
  }

  override _equals(other: ServerCredentials): boolean {
    return this === other;
  }

  /** The structural view the transport factory binds with (grpc-js's real class has no `_credentials` marker). */
  asTransportCredentials(): GrpcServerCredentialsLike {
    return this as unknown as GrpcServerCredentialsLike;
  }
}

function defaultValidate(pair: TlsKeyCertPem): void {
  tls.createSecureContext({ key: pair.key, cert: pair.cert });
}
