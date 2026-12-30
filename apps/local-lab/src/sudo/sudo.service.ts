import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const MAX_CONSECUTIVE_REJECTIONS = 3;
const REJECTION_COOLDOWN_MS = 30_000;
const KEEPALIVE_INTERVAL_MS = 60_000;

/** Ceiling on how long one accepted password can hold root, long enough for the slowest op (a full
 *  fleet rebuild) but not open-ended. Renewal only stops here; the ticket lapses on sudo's own timeout. */
export const SUDO_MAX_GRACE_MS = 30 * 60_000;
const SUDOERS_D = '/etc/sudoers.d';
const PROBE_FALLBACK = '/usr/bin/true';
const DROP_IN_PREFIX = 'hydraos-sim';
const LEGACY_DROP_IN = 'brokkr-sim';

const SETUP_HINT = 'run `task sudo:setup` in a terminal (its one prompt needs a tty), then retry';

export interface SudoPreflight {
  ok: boolean;
  reason?: string;
}

/** Drop-ins are named for the helper they authorise, so sibling checkouts at other revisions never
 *  overwrite each other. Same derivation as install-sim-sudoers.sh / modules/sudo.nix. */
export function sudoersDropInName(helperBin: string): string | null {
  const store = basename(dirname(dirname(helperBin)));
  return /^[0-9a-z]{12}/.test(store) ? `${DROP_IN_PREFIX}-${store.slice(0, 12)}` : null;
}

/** Does the host's installed policy authorise THIS checkout's helper — the one question that
 *  survives concurrent checkouts. Pure; an unknown helper or unreadable sudoers.d pins nothing. */
export function sudoersDrift(input: { helperBin: string | null; installed: string[] | null }): string | null {
  if (input.helperBin === null || input.installed === null) return null;
  const expected = sudoersDropInName(input.helperBin);
  if (expected === null) return null;
  // presence is not effect: the legacy drop-in declares Cmnd_Alias names, and sudo keeps only the
  // first file defining one, so it voids this checkout's drop-in even while that file is installed
  if (expected !== LEGACY_DROP_IN && input.installed.includes(LEGACY_DROP_IN))
    return `the legacy host-wide ${LEGACY_DROP_IN} drop-in shadows this checkout's`;
  if (input.installed.includes(expected)) return null;
  return input.installed.some((entry) => entry.startsWith(DROP_IN_PREFIX) || entry.startsWith(LEGACY_DROP_IN))
    ? "the installed passwordless sim sudo drop-ins authorise other checkouts' helpers, not this one"
    : 'the passwordless sim sudo drop-in has never been installed';
}

function simPrivBin(): string | null {
  return process.env.LOCAL_SIM_PRIV_BIN || null;
}

function installedDropIns(): string[] | null {
  try {
    return readdirSync(SUDOERS_D);
  } catch {
    return null;
  }
}

/** TTY-less, so a sudo prompt would hang; the supported path is the NOPASSWD drop-in (`sudo:setup`) — the `-S -v` ticket fallback is best-effort (macOS tty_tickets) and the password is never stored. */
@Injectable()
export class SudoService {
  private readonly log = new Logger(SudoService.name);
  private keepAlive?: NodeJS.Timeout;
  private graceUntil = 0;
  private rejections = 0;
  private cooldownUntil = 0;
  private attemptInFlight = false;

  /** Probes the real helper: a sibling checkout's drop-in allowlists /usr/bin/true too, so that
   *  probe answers for a policy that no longer authorises this checkout. */
  async available(): Promise<boolean> {
    const helper = simPrivBin();
    return this.exitOk(helper ? ['-n', helper, 'noop'] : ['-n', PROBE_FALLBACK]);
  }

  /** Gate for every op that reaches root from a tty-less child: a live ticket is not enough, the
   *  installed policy must still authorise this checkout's helper or the next root call fails. */
  async preflight(): Promise<SudoPreflight> {
    // drift first: a cached ticket makes `available()` pass over a policy that authorises nothing,
    // and its generic answer would hide that
    const drift = sudoersDrift({ helperBin: simPrivBin(), installed: installedDropIns() });
    if (drift) return { ok: false, reason: `${drift}, so the next root call would fail — ${SETUP_HINT}.` };
    if (!(await this.available()))
      return {
        ok: false,
        reason: `sudo -n is unavailable — this op reaches root from a child with no tty, which cannot answer a password prompt. To fix it, ${SETUP_HINT}.`,
      };
    return { ok: true };
  }

  async cache(password: string): Promise<boolean> {
    const remainingMs = this.cooldownUntil - Date.now();
    if (remainingMs > 0) {
      throw new HttpException(
        `too many rejected sudo attempts; retry in ${Math.ceil(remainingMs / 1000)}s`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (this.attemptInFlight) {
      throw new HttpException('a sudo attempt is already in flight', HttpStatus.TOO_MANY_REQUESTS);
    }
    // must stay await-free between the gates above and this claim, or a concurrent burst all passes
    this.attemptInFlight = true;
    try {
      const ok = await this.exitOk(['-S', '-v'], password + '\n');
      if (ok) {
        this.rejections = 0;
        this.cooldownUntil = 0;
        this.startKeepAlive();
        return true;
      }
      this.rejections += 1;
      // counter is deliberately not cleared here, so every further rejection re-arms the cooldown
      if (this.rejections >= MAX_CONSECUTIVE_REJECTIONS) this.cooldownUntil = Date.now() + REJECTION_COOLDOWN_MS;
      this.log.warn('sudo credential rejected');
      return false;
    } finally {
      this.attemptInFlight = false;
    }
  }

  /** Deadline is set from the accepted password, not from the last renewal, so the renewals can never
   *  walk it forward — only a fresh password does. */
  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.graceUntil = Date.now() + SUDO_MAX_GRACE_MS;
    this.keepAlive = setInterval(() => void this.renewGrace(), KEEPALIVE_INTERVAL_MS);
    this.keepAlive.unref?.();
  }

  private async renewGrace(): Promise<void> {
    if (Date.now() >= this.graceUntil) {
      this.log.log('sudo grace expired; a fresh password is needed to reach root again');
      this.stopKeepAlive();
      return;
    }
    if (!(await this.exitOk(['-n', '-v']))) this.stopKeepAlive();
  }

  private stopKeepAlive(): void {
    clearInterval(this.keepAlive);
    this.keepAlive = undefined;
    this.graceUntil = 0;
  }

  private exitOk(args: string[], stdin?: string): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn('sudo', args, { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
      if (stdin !== undefined) {
        child.stdin.write(stdin);
        child.stdin.end();
      } else {
        child.stdin.end();
      }
    });
  }
}
