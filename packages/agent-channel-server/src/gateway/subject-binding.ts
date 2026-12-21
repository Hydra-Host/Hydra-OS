import { NO_BOOT_BINDING, type AuthSubject, type BootBinding } from '../auth-subject';

const V4_MAPPED_PREFIX = '::ffff:';

export function subjectBinding(subject: AuthSubject | null): BootBinding {
  if (subject === null || subject.kind === 'bridge') return NO_BOOT_BINDING;
  return { bootId: subject.bootId, peerIp: subject.peerIp, planId: subject.planId };
}

export function normalizePeerIp(ip: string | null): string | null {
  if (ip === null) return null;
  const lower = ip.trim().toLowerCase();
  return lower.startsWith(V4_MAPPED_PREFIX) ? lower.slice(V4_MAPPED_PREFIX.length) : lower;
}

export function peerMatches(tokenPeerIp: string | null, callerPeerIp: string | null): boolean {
  if (tokenPeerIp === null) return true;
  return normalizePeerIp(tokenPeerIp) === normalizePeerIp(callerPeerIp);
}
