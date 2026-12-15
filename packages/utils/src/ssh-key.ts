export const SSH_KEY_TYPES = [
  'ssh-dss',
  'ssh-rsa',
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'sk-ssh-ed25519@openssh.com',
] as const;

type SshKeyTypeName = (typeof SSH_KEY_TYPES)[number];

export type ParsedSshPublicKey = { type: SshKeyTypeName; blob: Uint8Array } | { problem: string };

const ED25519_KEY_BYTES = 32;
const CURVE_POINT_BYTES: Record<string, number> = { nistp256: 65, nistp384: 97, nistp521: 133 };

/** Serializes a user's key creates. Every writer MUST use this key; a second literal reopens the race. */
export const sshKeyCreateLockKey = (userId: string): string => `sshkey:${userId}`;

export function normalizeSshKey(publicKey: string): string {
  return publicKey
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('')
    .trim();
}

/** Accepts an OpenSSH public key line, optionally with authorized_keys options before the type and a comment after the key data. */
export function parseSshPublicKey(publicKey: string): ParsedSshPublicKey {
  const tokens = normalizeSshKey(publicKey).split(/\s+/);
  if (tokens.length < 2) return { problem: 'Incomplete or improperly formatted key' };

  const index = tokens.findIndex(isSshKeyType);
  const type = tokens[index];
  if (type === undefined || !isSshKeyType(type)) {
    return { problem: `Unsupported key type. Paste an OpenSSH public key of type ${SSH_KEY_TYPES.join(', ')}` };
  }
  const data = tokens[index + 1];
  if (!data) return { problem: 'Incomplete or improperly formatted key' };

  const blob = decodeBase64(data);
  const fields = blob && readSshStrings(blob);
  if (!blob || !fields || !matchesKeyType(type, fields)) {
    return { problem: `The key data is not a valid ${type} public key` };
  }
  return { type, blob };
}

function isSshKeyType(token: string): token is SshKeyTypeName {
  return SSH_KEY_TYPES.some((type) => type === token);
}

function decodeBase64(data: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  try {
    return Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The key data is a sequence of uint32-length-prefixed fields; null unless they cover it exactly. */
function readSshStrings(blob: Uint8Array): Uint8Array[] | null {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const fields: Uint8Array[] = [];
  let offset = 0;
  while (offset < blob.length) {
    if (offset + 4 > blob.length) return null;
    const length = view.getUint32(offset);
    offset += 4;
    if (offset + length > blob.length) return null;
    fields.push(blob.subarray(offset, offset + length));
    offset += length;
  }
  return fields;
}

function matchesKeyType(type: SshKeyTypeName, fields: Uint8Array[]): boolean {
  const [name, ...rest] = fields;
  if (!name || new TextDecoder().decode(name) !== type) return false;
  switch (type) {
    case 'ssh-rsa':
      return rest.length === 2;
    case 'ssh-dss':
      return rest.length === 4;
    case 'ssh-ed25519':
      return rest.length === 1 && rest[0]?.length === ED25519_KEY_BYTES;
    case 'sk-ssh-ed25519@openssh.com':
      return rest.length === 2 && rest[0]?.length === ED25519_KEY_BYTES;
    case 'ecdsa-sha2-nistp256':
    case 'ecdsa-sha2-nistp384':
    case 'ecdsa-sha2-nistp521':
      return rest.length === 2 && isCurvePoint(type.slice('ecdsa-sha2-'.length), rest[0], rest[1]);
    case 'sk-ecdsa-sha2-nistp256@openssh.com':
      return rest.length === 3 && isCurvePoint('nistp256', rest[0], rest[1]);
  }
}

function isCurvePoint(curve: string, name: Uint8Array | undefined, point: Uint8Array | undefined): boolean {
  if (!name || !point || new TextDecoder().decode(name) !== curve) return false;
  return point.length === CURVE_POINT_BYTES[curve] && point[0] === 4;
}
