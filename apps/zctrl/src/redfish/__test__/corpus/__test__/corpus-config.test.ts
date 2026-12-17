import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { decodeModelFileName, encodeModelFileName, resolveCorpus, transcriptPath } from '../corpus-config.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-config-'));
fs.mkdirSync(path.join(root, 'samples'));

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('resolveCorpus', () => {
  it('reports absent without touching the repository probe when the variable is unset', () => {
    const explode = (): string | null => {
      throw new Error('repository root must not be probed for an unset corpus');
    };

    expect(resolveCorpus({}, explode)).toEqual({ status: 'absent' });
    expect(resolveCorpus({ REDFISH_CORPUS_DIR: '   ' }, explode)).toEqual({ status: 'absent' });
  });

  it('resolves the samples directory when the path is usable', () => {
    expect(resolveCorpus({ REDFISH_CORPUS_DIR: root }, () => null)).toEqual({
      status: 'present',
      corpusDir: root,
      samplesDir: path.join(root, 'samples'),
    });
  });

  it('throws rather than skipping when the configured path has no samples directory', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-empty-'));

    expect(() => resolveCorpus({ REDFISH_CORPUS_DIR: empty }, () => null)).toThrow(/no readable "samples" directory/);

    fs.rmSync(empty, { recursive: true, force: true });
  });

  it('refuses a corpus directory inside the repository', () => {
    expect(() => resolveCorpus({ REDFISH_CORPUS_DIR: path.join(root, 'nested') }, () => root)).toThrow(
      /resolves inside the repository/,
    );
  });

  it('still validates the path when no repository root can be determined', () => {
    expect(resolveCorpus({ REDFISH_CORPUS_DIR: root }, () => null).status).toBe('present');
  });

  it('builds a transcript path from the corpus triplet', () => {
    expect(transcriptPath('/corpus/samples', 'dell', 'idrac9', 'xe9680')).toBe(
      '/corpus/samples/dell/idrac9/xe9680.json',
    );
  });

  it('keeps a model with a path separator inside its controller directory', () => {
    expect(transcriptPath('/corpus/samples', 'ami', 'bmc', 'b650d4u-2l2t/bcm')).toBe(
      '/corpus/samples/ami/bmc/b650d4u-2l2t%2Fbcm.json',
    );
  });
});

describe('model file names', () => {
  it('leaves a name that is already a safe filename untouched', () => {
    expect(encodeModelFileName('sys-421ge-nbrt')).toBe('sys-421ge-nbrt');
    expect(encodeModelFileName('kr6288-x2-a0-r0-00')).toBe('kr6288-x2-a0-r0-00');
  });

  it('round-trips every character a discovered model can carry', () => {
    for (const model of ['b650d4u-2l2t/bcm', 'a\\b', 'x%2Fy', 'has space', 'ünïcodé', '../escape']) {
      expect(decodeModelFileName(encodeModelFileName(model))).toBe(model);
    }
  });

  it('encodes a traversal attempt into a single path segment', () => {
    expect(encodeModelFileName('../../etc/passwd')).toBe('..%2F..%2Fetc%2Fpasswd');
    expect(path.basename(encodeModelFileName('../../etc/passwd'))).toBe('..%2F..%2Fetc%2Fpasswd');
  });
});
