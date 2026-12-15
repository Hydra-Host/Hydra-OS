import { join } from 'node:path';

export const SPOKE_NIX = join(__dirname, '..', '..', '..', '..', '..', 'devenv', 'modules', 'spoke.nix');

export function nixStringBody(src: string, opener: string, from = 0): string {
  const open = src.indexOf(opener, from);
  const close = src.indexOf("'';", open);
  if (from === -1 || open === -1 || close === -1) {
    throw new Error(`no ${opener} body after offset ${from} in ${SPOKE_NIX}`);
  }
  return src.slice(open, close);
}

export function execBodyFrom(src: string, from = 0): string {
  return nixStringBody(src, "exec = ''", from);
}
