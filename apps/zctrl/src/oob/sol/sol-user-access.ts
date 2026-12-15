import { resultError, splitLines, splitOnFirstWhitespace } from './sol-ipmi-output';
import { SolPrerequisiteError } from './sol-prerequisite.error';
import type { SolCommandContext } from './sol-provisioning.types';

import type { IPMIDevice } from '@repo/ipmi';

const PRIVILEGE_ORDER: Record<string, number> = { USER: 2, OPERATOR: 3, ADMINISTRATOR: 4 };

export function privilegeMeets(userPriv: string, requiredPriv: string): boolean {
  const userRank = PRIVILEGE_ORDER[userPriv.toUpperCase()] ?? 0;
  const requiredRank = PRIVILEGE_ORDER[requiredPriv.toUpperCase()] ?? 0;
  return userRank >= requiredRank;
}

export async function findUserId(
  ctx: SolCommandContext,
  device: IPMIDevice,
  channel: number,
  username: string,
): Promise<number> {
  const result = await ctx.runRaw(device, ['user', 'list', String(channel)]);
  if (!result.ok) {
    throw new SolPrerequisiteError(`Failed to list users on channel ${channel}: ${resultError(result)}`);
  }

  await ctx.logger.debug(`user list output:\n${result.stdout}`, { jobId: ctx.jobId });

  const matches: number[] = [];
  for (const rawLine of splitLines(result.stdout)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('ID')) {
      continue;
    }
    const parts = splitOnFirstWhitespace(line, 2);
    if (parts.length < 2) {
      continue;
    }
    const first = parts[0];
    const second = parts[1];
    if (first === undefined || second === undefined) {
      continue;
    }
    if (!/^[+-]?\d+$/.test(first)) {
      continue;
    }
    const uid = Number.parseInt(first, 10);
    if (['true', 'false', 'on', 'off'].includes(second.toLowerCase())) {
      continue;
    }
    if (second === username) {
      matches.push(uid);
    }
  }

  if (matches.length === 0) {
    throw new SolPrerequisiteError(`User '${username}' not found in user list on channel ${channel}`);
  }
  if (matches.length > 1) {
    throw new SolPrerequisiteError(
      `Multiple user IDs matched '${username}' on channel ${channel}: ${JSON.stringify(matches)}`,
    );
  }
  const uid = matches[0];
  if (uid === undefined) {
    throw new SolPrerequisiteError(`User '${username}' not found in user list on channel ${channel}`);
  }
  return uid;
}

export async function readUserPrivilege(
  ctx: SolCommandContext,
  device: IPMIDevice,
  channel: number,
  userId: number,
): Promise<string> {
  const result = await ctx.runRaw(device, ['channel', 'getaccess', String(channel), String(userId)]);
  if (!result.ok) {
    throw new SolPrerequisiteError(
      `Failed to read user access for user ${userId} on channel ${channel}: ${resultError(result)}`,
    );
  }

  await ctx.logger.debug(`channel getaccess output:\n${result.stdout}`, { jobId: ctx.jobId });

  const match = /^Privilege Level\s*:\s*(\w+)\s*$/m.exec(result.stdout);
  if (match === null || match[1] === undefined) {
    throw new SolPrerequisiteError(
      `Could not parse privilege level from channel getaccess output for user ${userId} on channel ${channel}`,
    );
  }
  return match[1].toUpperCase();
}
