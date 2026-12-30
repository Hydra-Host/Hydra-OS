# Export-Control Compliance — encryption source in the OSS tree

> **STATUS: DRAFT — NOT A LEGAL DETERMINATION.** Every classification, exception, and
> obligation below is a working hypothesis prepared by engineering to scope the question.
> It **requires legal/compliance sign-off** before the OSS release and before any notification
> is sent. Nothing here asserts an authoritative ECCN, and no filing has been made.

The related LICENSE/NOTICE work is already addressed — the package ships under Apache-2.0
with the repo-level `NOTICE`/`THIRD-PARTY-LICENSES.md`.

## 1. Cryptography inventory (what is actually present in the released tree)

This inventory covers all encryption source code that ships in the public OSS tree, not only
`packages/crypto/`. Several proprietary packages and internal-infrastructure paths are excluded
from the public sync, but every path inventoried below — `packages/crypto` and the `apps/zctrl`
sources named — ships publicly. All primitives are standard and come from Node's built-in
`node:crypto` — there is **no bespoke algorithm**.

### 1a. `@repo/crypto` (`packages/crypto/`)

Implements an authenticated Diffie-Hellman seal/open envelope and a standalone AES-256-GCM
at-rest column-encryption envelope, with **zero third-party crypto dependency** (the package
has only dev dependencies; see `packages/crypto/package.json`).

| Primitive       | Algorithm                                             | `node:crypto` API                                         | Location                                  |
| --------------- | ----------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------- |
| Key agreement   | x25519 ECDH                                           | `generateKeyPairSync('x25519')`, `diffieHellman()`        | `src/auth-dh.ts:74`, `:54-55`, `:104-105` |
| KDF             | HKDF-SHA256                                           | `hkdfSync('sha256', ...)`                                 | `src/auth-dh.ts:34`                       |
| AEAD            | AES-256-GCM (256-bit key, 12-byte nonce, 16-byte tag) | `createCipheriv` / `createDecipheriv('aes-256-gcm', ...)` | `src/auth-dh.ts:61`, `:111`               |
| AEAD (at rest)  | AES-256-GCM (256-bit key, 12-byte nonce, 16-byte tag) | `createCipheriv` / `createDecipheriv('aes-256-gcm', ...)` | `src/at-rest.ts:61`, `:77`                |
| KDF (det. eph.) | HMAC-SHA256                                           | `createHmac('sha256', ...)`                               | `src/seal-deterministic.ts:22`            |
| KDF (KEK wrap)  | HKDF-SHA256                                           | `hkdfSync('sha256', ...)`                                 | `src/kek-wrap.ts:14`                      |
| AEAD (KEK wrap) | AES-256-GCM (256-bit key, 12-byte nonce, 16-byte tag) | `createCipheriv` / `createDecipheriv('aes-256-gcm', ...)` | `src/kek-wrap.ts:19`, `:30`               |
| RNG             | Nonce generation                                      | `randomBytes(12)`                                         | `src/at-rest.ts:54`, `src/kek-wrap.ts:18` |
| AAD             | Canonical additional-authenticated-data struct        | (plain serialization, not crypto)                         | `src/aad.ts`                              |

The at-rest envelope (`AtRestEncryptor`) frames as `base64(nonce(12) ‖ ciphertext ‖ tag(16))`
and was extracted from the zone controller's former Redis encryptor into the shared package. It is
consumed by the hub admin API for DB column encryption (keyed via `ZONE_SECRETS_AT_REST_KEY`, and via `ZONE_REDIS_CREDENTIAL_KEY` for the Redis credential columns, which the hub app also reads)
and by the zone controller for Redis value encryption (keyed via `BRIDGE_AT_REST_KEY`, §1b).

The KEK wrap (`wrapWithKek` / `unwrapWithKek`) frames as `base64(nonce(12) ‖ tag(16) ‖ ciphertext)`
under an HKDF-derived key (`deriveKekWrappingKey`), AAD-bound. It is consumed by the hub for the
device-secret reveal stash and by the admin API for SSH CA key storage.

Public API surface (shipped in the OSS tree): `seal`, `sealDeterministic`, `open`, `derivePublicKey`,
`AtRestEncryptor`, the KEK-wrap functions, plus the AAD canonicalizer and error types — re-exported from
`src/index.ts`. `src/envelope.ts` adds the sealed-envelope constants and reason codes and the
`isSealedEnvelope` shape check: plain values and a property test, no cryptography.

### 1b. Zone controller Redis at-rest encryption (`apps/zctrl/src/common/redis/redis-client/redis.client.ts`)

Formerly a **second, independent** AES-256-GCM implementation
(`redis-encryptor.ts`). That copy has been **deleted**: the zone controller's Redis value
encryption is now a **consumer** of §1a's `AtRestEncryptor` (the shared file was
originally extracted from it), so only one at-rest AEAD implementation ships.
Envelope framing and key handling are unchanged: `base64(nonce(12) ‖ ciphertext ‖ tag(16))`,
key supplied via `BRIDGE_AT_REST_KEY` (32 raw bytes, base64-encoded).

### 1c. Zone controller zone-crypto bootstrap (`apps/zctrl/src/startup/zone-crypto-bootstrap.ts`)

Uses `node:crypto` **directly** (not via `@repo/crypto`) for enrollment-handshake integrity and
local key generation. The AEAD seal/open in `apps/zctrl/src/zone-crypto/sealed-envelope.service.ts`
is a **consumer** of `@repo/crypto` (calls `seal`/`open`), not an independent implementation.

| Primitive        | Algorithm   | `node:crypto` API               | Location                       |
| ---------------- | ----------- | ------------------------------- | ------------------------------ |
| MAC              | HMAC-SHA256 | `createHmac('sha256', ...)`     | `zone-crypto-bootstrap.ts:104` |
| Constant-time eq | —           | `timingSafeEqual()`             | `zone-crypto-bootstrap.ts:478` |
| Key generation   | x25519      | `generateKeyPairSync('x25519')` | `zone-crypto-bootstrap.ts:112` |

### 1d. Zone controller local job sealing (`apps/zctrl/src/bullmq/zctrl-local-sig.ts`)

Uses `node:crypto` **directly** (not via `@repo/crypto`) to seal and open the jobs the zone
controller queues for itself (`sealZctrlLocalJob` / `openZctrlLocalJob`), under a key derived
from the zone's local root.

| Primitive | Algorithm                                             | `node:crypto` API                                         | Location                        |
| --------- | ----------------------------------------------------- | --------------------------------------------------------- | ------------------------------- |
| KDF       | HKDF-SHA256                                           | `hkdfSync('sha256', ...)`                                 | `zctrl-local-sig.ts:28`         |
| AEAD      | AES-256-GCM (256-bit key, 12-byte nonce, 16-byte tag) | `createCipheriv` / `createDecipheriv('aes-256-gcm', ...)` | `zctrl-local-sig.ts:74`, `:110` |
| RNG       | Nonce generation                                      | `randomBytes(12)`                                         | `zctrl-local-sig.ts:73`         |

Sections 2 and 4 name §1a and §1c as the implementing entries; this entry is not yet reflected there.

### How `@repo/crypto` is used

- **Device-token / zone controller↔hub auth sealing.** The seal/open envelope authenticates and
  encrypts payloads exchanged between the hub and zone controller agents.
  - API side: `apps/api/src/zone-crypto/zone-crypto.config.ts`
  - Zone controller side: `apps/zctrl/src/zone-crypto/sealed-envelope.service.ts`,
    `apps/zctrl/src/bullmq/seal-outbound-payload.ts`, `.../results.service.ts`

`@repo/crypto` is marked `"private": true`, which only blocks `npm publish` to a registry. Its
**source files still ship in the public OSS repository tree** — as do the §1b/§1c zone controller
sources, which are not a separately published package at all — which is what raises the
publicly-available-encryption-source question. `private` does not change the analysis.

## 2. Likely classification path (DRAFT — requires legal sign-off)

This is the _expected_ path for standard, publicly-available open-source encryption source
code. It is **not** a determination.

1. **ECCN 5D002** — Encryption "software" under EAR Category 5, Part 2 (Information Security).
   Encryption source code is generally classified here. This applies to both implementing
   inventory entries (§1a `@repo/crypto`, §1c zone controller enrollment HMAC/keygen); §1b is now a
   consumer of §1a rather than an independent implementation.
2. **EAR §740.13(e) — "TSU" license exception (publicly available encryption source code).**
   Publicly available open-source encryption source code is typically eligible for the TSU
   exception. TSU requires a **one-time email notification** of the internet location of the
   source code to BIS and the NSA — **not** a license application, and **not** an ongoing
   reporting burden, provided the source remains publicly available and unchanged in a way that
   would require re-notification.
3. **No license required if TSU applies.** The obligation reduces to sending (and archiving)
   the notification email below before/at publication.

Open questions for legal:

- Does the release jurisdiction actually require the TSU notification for these standard
  primitives, or is the code "publicly available" in a way that needs no notification?
- `@repo/crypto` is **not** the sole implementer. The inventory above identifies one additional
  independent `node:crypto` use in the public tree: zone controller enrollment HMAC-SHA256 / x25519
  keygen (§1c). (The former second AES-256-GCM implementation — the zone controller Redis at-rest
  encryptor, §1b — has been deleted in favor of consuming §1a.) Both implementers use only standard
  `node:crypto` primitives, so they are expected to fall under the same 5D002 /
  publicly-available classification — but each must be classified explicitly rather than
  assumed to be a mere consumer of `@repo/crypto`.

## 3. TSU notification email — TEMPLATE (DO NOT SEND WITHOUT SIGN-OFF)

> **REQUIRES LEGAL/COMPLIANCE SIGN-OFF BEFORE SENDING.** Replace `{{REPO_URL}}` with the
> public source URL and confirm recipients/wording with legal. This template is provided for
> convenience only; it is not advice that a notification is required.

```text
To: crypt@bis.doc.gov, enc@nsa.gov
Subject: Notification of publicly available encryption source code (EAR 740.13(e) / 742.15(b))

To whom it may concern,

Pursuant to the notification requirement for publicly available encryption source code under
the Export Administration Regulations, this email provides notice of the internet location of
publicly available open-source encryption source code.

  Product / package: Hydra OS (open-source encryption source code)
  Internet location (source URL): {{REPO_URL}}
  Description: Open-source TypeScript source implementing, using only standard primitives
    exposed by the Node.js runtime: (1) an authenticated Diffie-Hellman envelope (x25519 ECDH
    key agreement, HKDF-SHA256 key derivation, AES-256-GCM authenticated encryption, with the
    ephemeral key generated at random or derived with HMAC-SHA256); (2) an
    AES-256-GCM at-rest encryption envelope; and (3) HMAC-SHA256 message authentication with
    x25519 key generation for an enrollment handshake. No proprietary or non-standard
    cryptographic algorithm is implemented.

  Submitter: Hydrahost, Inc.
  Contact: <name>, <title>, <email>, <phone>

Please contact us if any additional information is required.

Regards,
<name>
Hydrahost, Inc.
```

## 4. Pre-publish release checklist (export control)

Add to the release gate (alongside `release/public-sync-exclude.txt` and the public-sync
checks). Each item is a hard gate before the OSS publication:

- [ ] **ECCN determination recorded.** Legal/compliance has classified both implementing
      inventory entries (§1a `@repo/crypto`, §1c zone controller enrollment HMAC/keygen)
      (expected 5D002 / publicly-available encryption source) and recorded the determination.
- [ ] **TSU notification, if required.** If legal determines a TSU notification is required,
      the §740.13(e) email (Section 3 above, with `{{REPO_URL}}` filled in) has been sent to
      `crypt@bis.doc.gov` and `enc@nsa.gov`, and the sent confirmation is archived with the
      release artifacts.
- [ ] **Release checklist references this clearance.** This document is linked from
      the release checklist and the determination/confirmation are attached to the release.
