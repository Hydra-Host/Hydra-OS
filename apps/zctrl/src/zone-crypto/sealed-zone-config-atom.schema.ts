import { z } from 'zod';

export const sealedZoneConfigAtomSchema = z.object({
  zoneKeyId: z.string().min(1),
  keyGen: z.number().int().nonnegative(),
  ephPub: z.string().base64(),
  ciphertext: z.string().base64(),
  tag: z.string().base64(),
});

export type SealedZoneConfigAtom = z.infer<typeof sealedZoneConfigAtomSchema>;
