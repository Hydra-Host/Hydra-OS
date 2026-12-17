import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

const envSchema = z.object({
  REDFISH_CORPUS_DIR: z
    .string()
    .transform((value) => value.trim())
    .optional(),
});

export type CorpusResolution = { status: 'absent' } | { status: 'present'; corpusDir: string; samplesDir: string };

export type RepositoryRootReader = () => string | null;

let cachedRepositoryRoot: string | null | undefined;

export function gitRepositoryRoot(): string | null {
  if (cachedRepositoryRoot !== undefined) return cachedRepositoryRoot;
  try {
    cachedRepositoryRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    cachedRepositoryRoot = null;
  }
  return cachedRepositoryRoot;
}

export function isInsideRepository(repositoryRoot: string, candidate: string): boolean {
  const relative = path.relative(repositoryRoot, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isReadableDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function resolveCorpus(
  env: NodeJS.ProcessEnv = process.env,
  readRepositoryRoot: RepositoryRootReader = gitRepositoryRoot,
): CorpusResolution {
  const configured = envSchema.parse(env).REDFISH_CORPUS_DIR;
  if (!configured) return { status: 'absent' };

  const corpusDir = path.resolve(configured);
  const repositoryRoot = readRepositoryRoot();
  if (repositoryRoot !== null && isInsideRepository(repositoryRoot, corpusDir)) {
    throw new Error(
      `REDFISH_CORPUS_DIR "${corpusDir}" resolves inside the repository at "${repositoryRoot}"; ` +
        'the Redfish transcript corpus must never enter the tree',
    );
  }

  const samplesDir = path.join(corpusDir, 'samples');
  if (!isReadableDirectory(samplesDir)) {
    throw new Error(
      `REDFISH_CORPUS_DIR "${corpusDir}" has no readable "samples" directory; ` +
        'point it at the directory containing samples/<vendor>/<controller>/<model>.json',
    );
  }

  return { status: 'present', corpusDir, samplesDir };
}

const FILENAME_UNSAFE = /[^A-Za-z0-9._-]/g;

export function encodeModelFileName(model: string): string {
  return model.replace(FILENAME_UNSAFE, (character) =>
    [...Buffer.from(character, 'utf8')].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(''),
  );
}

export function decodeModelFileName(fileName: string): string {
  const bytes = fileName.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

export function transcriptPath(samplesDir: string, vendor: string, controller: string, model: string): string {
  return path.join(samplesDir, vendor, controller, `${encodeModelFileName(model)}.json`);
}
