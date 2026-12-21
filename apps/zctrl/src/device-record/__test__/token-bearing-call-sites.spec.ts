import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..');
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8');

describe('token-bearing responses', () => {
  it('mints a bootstrap token in one production file, behind the guard', () => {
    const orchestration = read('initrd/initrd-orchestration.service.ts');
    expect(orchestration).toContain('createTokenBearingGuard(');
    expect(orchestration).not.toContain('decideTokenBearing(');
    expect(orchestration.indexOf('this.decide(')).toBeLessThan(orchestration.indexOf('mintBootstrap('));
    expect(orchestration.match(/mintBootstrap\(/g)).toHaveLength(1);
    expect(orchestration.match(/this\.decide\(/g)).toHaveLength(1);
  });

  it('builds both guards from one factory', () => {
    const module = read('ipxe/ipxe.module.ts');
    expect(module).toContain('createTokenBearingGuard(');
    expect(module).not.toContain('decideTokenBearing(');
  });

  it('asks the guard before the custom script', () => {
    const chain = read('ipxe/chain-decision.ts');
    expect(chain).not.toContain('void request;');
    expect(chain.indexOf('ctx.mayServeToken(')).toBeLessThan(chain.indexOf('renderer.render_custom('));
    expect(chain.indexOf('ctx.mayServeToken(')).toBeGreaterThan(-1);
  });
});
