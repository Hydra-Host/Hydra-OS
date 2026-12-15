// The hub's own envelope version, freshness window and skew tolerance must behave exactly as @repo/crypto's
// constants say, until the hub imports them. Setup mirrors sealed-envelope.service.spec.ts.
import { Test } from '@nestjs/testing';
import {
  type Aad,
  canonicalizeAad,
  CURRENT_ENVELOPE_VERSION,
  derivePublicKey,
  FRESHNESS_WINDOW_MS,
  isSealedEnvelope as packageIsSealedEnvelope,
  seal,
  SKEW_TOLERANCE_MS,
} from '@repo/crypto';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { ZoneCryptoConfig } from '../../zone-crypto/zone-crypto.config';
import { ZoneCryptoRepository } from '../../zone-crypto/zone-crypto.repository';
import { SealedEnvelopeService } from '../sealed-envelope.service';
import { isSealedEnvelope as hubIsSealedEnvelope } from '../sealed-envelope.types';

const ZONE_ID = '00000000-0000-4000-8000-000000000001';
const NOW = 1_800_000_000_000;

function rawPriv(): Buffer {
  const { privateKey } = generateKeyPairSync('x25519');
  return Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32));
}

const HUB_PRIV = rawPriv();
const HUB_PUB = derivePublicKey(HUB_PRIV);
const ZONE_PRIV = rawPriv();
const ZONE_PUB = derivePublicKey(ZONE_PRIV);

function zctrlToHubEnvelope(createdAt: number, envelopeV: number = CURRENT_ENVELOPE_VERSION) {
  const aad: Aad = {
    aad_v: 1,
    zone_id: ZONE_ID,
    queue_name: 'inbox',
    direction: 'bridge_to_hub',
    job_id: 'result-1',
    created_at: createdAt,
  };
  const sealed = seal(ZONE_PRIV, HUB_PUB, Buffer.from('{"ok":true}'), canonicalizeAad(aad));
  return {
    envelope_v: envelopeV,
    aad,
    eph_pub: sealed.ephPub.toString('base64'),
    ciphertext: sealed.ciphertext.toString('base64'),
    tag: sealed.tag.toString('base64'),
  };
}

describe('hub sealed-envelope service agrees with the @repo/crypto envelope constants', () => {
  let service: SealedEnvelopeService;
  let warn: Mock;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    warn = vi.fn();
    const module = await Test.createTestingModule({
      providers: [
        SealedEnvelopeService,
        { provide: ZoneCryptoConfig, useValue: { isAvailable: true, privateKey: HUB_PRIV, publicKey: HUB_PUB } },
        {
          provide: ZoneCryptoRepository,
          useValue: { findEnrollmentByZoneId: vi.fn().mockResolvedValue({ zoneId: ZONE_ID, zonePub: ZONE_PUB }) },
        },
        {
          provide: `LoggerService${SealedEnvelopeService.name}`,
          useValue: { log: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
        },
      ],
    }).compile();
    service = module.get(SealedEnvelopeService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const open = (createdAt: number, envelopeV?: number) =>
    service.openZctrlToHub(zctrlToHubEnvelope(createdAt, envelopeV), { queueName: 'inbox' });

  it('seals with the package envelope version', async () => {
    const env = await service.sealHubToZctrl(ZONE_ID, Buffer.from('x'), {
      aad_v: 1,
      zone_id: ZONE_ID,
      queue_name: 'lifecycle',
      direction: 'hub_to_bridge',
      job_id: 'plan-1',
      created_at: NOW,
    });
    expect(env.envelope_v).toBe(CURRENT_ENVELOPE_VERSION);
  });

  it('opens the package envelope version and rejects the next one', async () => {
    await expect(open(NOW)).resolves.toMatchObject({ zoneId: ZONE_ID });
    await expect(open(NOW, CURRENT_ENVELOPE_VERSION + 1)).rejects.toMatchObject({ reason: 'malformed_envelope' });
  });

  it('does not warn at exactly the freshness window', async () => {
    await open(NOW - FRESHNESS_WINDOW_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns one millisecond past the freshness window, naming the window', async () => {
    await open(NOW - FRESHNESS_WINDOW_MS - 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`reason=stale) age=${FRESHNESS_WINDOW_MS + 1}ms exceeds window ${FRESHNESS_WINDOW_MS}ms`),
    );
  });

  it('does not warn at exactly the skew tolerance', async () => {
    await open(NOW + SKEW_TOLERANCE_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns one millisecond past the skew tolerance, naming the tolerance', async () => {
    await open(NOW + SKEW_TOLERANCE_MS + 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `reason=future_skew) skew=${SKEW_TOLERANCE_MS + 1}ms exceeds tolerance ${SKEW_TOLERANCE_MS}ms`,
      ),
    );
  });

  it.each([
    [{ envelope_v: CURRENT_ENVELOPE_VERSION }],
    [{ envelope_v: undefined }],
    [{ payload: 1 }],
    [{}],
    [[]],
    [null],
    [undefined],
    ['envelope_v'],
    [1],
  ])('isSealedEnvelope agrees with the package for %j', (data) => {
    expect(hubIsSealedEnvelope(data)).toBe(packageIsSealedEnvelope(data));
  });
});
