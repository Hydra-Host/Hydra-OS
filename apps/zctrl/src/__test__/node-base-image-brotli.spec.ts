// Proves the Node.js base images of the zone controller and telegraf-manager carry brotli 1.2.1 or later.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const APPS = resolve(__dirname, '../../..');
const BASE_IMAGE = 'node:24.22-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5';
const CHECK = /^RUN node -e '([^'\n]+)'$/m;

const read = (path: string) => readFileSync(resolve(APPS, path), 'utf-8');

function nodeFromLines(dockerfile: string): { image: string; stage: string }[] {
  return [...dockerfile.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(node:\S+)\s+AS\s+(\S+)\s*$/gim)].map((m) => ({
    image: m[1],
    stage: m[2],
  }));
}

function stageBody(dockerfile: string, stage: string): string {
  const start = dockerfile.search(
    new RegExp(`^FROM\\s+(?:--platform=\\S+\\s+)?node:\\S+\\s+AS\\s+${stage}\\s*$`, 'im'),
  );
  if (start < 0) throw new Error(`stage ${stage} not found`);
  const rest = dockerfile.slice(start);
  const next = rest.slice(1).search(/^FROM\s/m);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

function runCheck(script: string, brotli: string): { exitCode: number | null; messages: string[] } {
  let exitCode: number | null = null;
  const messages: string[] = [];
  const fakeProcess = {
    versions: { brotli },
    exit: (code: number) => {
      exitCode = code;
    },
  };
  new Function('process', 'console', script)(fakeProcess, { error: (message: string) => messages.push(message) });
  return { exitCode, messages };
}

const IMAGES: { dockerfile: string; checked: string[] }[] = [
  { dockerfile: 'zctrl/Dockerfile', checked: ['node-base', 'release'] },
  { dockerfile: 'telegraf-manager/Dockerfile', checked: ['node-base', 'release'] },
];

describe('node base images bundle a patched brotli decoder', () => {
  it.each(IMAGES)('$dockerfile builds every node stage on the one pinned base image', ({ dockerfile }) => {
    const lines = nodeFromLines(read(dockerfile));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.image, `${dockerfile} stage ${line.stage}`).toBe(BASE_IMAGE);
  });

  it.each(IMAGES)(
    '$dockerfile checks the bundled brotli right after the FROM of each runtime stage',
    ({ dockerfile, checked }) => {
      const text = read(dockerfile);
      for (const stage of checked) {
        const body = stageBody(text, stage).split('\n');
        const run = body.slice(1).find((line) => !line.startsWith('#'));
        expect(run, `${dockerfile} stage ${stage}`).toMatch(CHECK);
      }
    },
  );

  describe('the check script', () => {
    const script = CHECK.exec(read('zctrl/Dockerfile'))?.[1] ?? '';

    it('is the same script in every Dockerfile', () => {
      expect(script).not.toBe('');
      for (const { dockerfile } of IMAGES) expect(CHECK.exec(read(dockerfile))?.[1]).toBe(script);
    });

    it.each(['1.2.1', '1.2.2', '1.3.0', '1.10.0', '2.0.0', '1.2.10'])('accepts brotli %s', (version) => {
      expect(runCheck(script, version).exitCode).toBeNull();
    });

    it.each(['1.2.0', '1.1.9', '1.0.0', '0.9.9', '1.2', '1.2.x'])('rejects brotli %s', (version) => {
      const { exitCode, messages } = runCheck(script, version);
      expect(exitCode).toBe(1);
      expect(messages).toEqual([`bundled brotli ${version} is older than 1.2.1`]);
    });
  });
});
