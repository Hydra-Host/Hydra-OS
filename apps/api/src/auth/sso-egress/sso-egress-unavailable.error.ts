import { InternalServerErrorException } from '@nestjs/common';

/** The guard cannot check outbound requests any more. A fault of the hub, so never a failed discovery of an issuer. */
export class SsoEgressUnavailableError extends InternalServerErrorException {
  constructor() {
    super('Single sign-on is unavailable');
  }
}
