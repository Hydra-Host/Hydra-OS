import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import { NestFactory } from '@nestjs/core';
import { ActiveRecordRegistry } from '@repo/active-record';

import { getErrorMessage } from '../common/error-utils';
import { EventLogService } from '../event-log/event-log.service';
import { PrismaClient } from '../prisma/prisma.client';
import {
  type CaptureSessionDeps,
  endArgsSchema,
  endCaptureSession,
  prismaCaptureSessionStore,
  readSessionFile,
  recordCaptureGuards,
  type Refused,
  reserveSessionFile,
  startArgsSchema,
  startCaptureSessionWithFile,
} from './bios-capture-session.helpers';
import { BiosCaptureSessionModule } from './bios-capture-session.module';

interface Command {
  prepare(args: readonly string[]): (deps: CaptureSessionDeps) => Promise<number>;
}

function refusal(result: Refused): number {
  process.stderr.write(`[bios-capture-session] refused: ${result.reason}: ${result.detail}\n`);
  return 2;
}

const COMMANDS: Readonly<Record<string, Command>> = {
  start: {
    prepare(args) {
      const { values } = parseArgs({
        args: [...args],
        strict: true,
        allowPositionals: false,
        options: {
          operator: { type: 'string' },
          device: { type: 'string' },
          consent: { type: 'string' },
          reason: { type: 'string' },
          'capture-set': { type: 'string' },
          'wedge-risk': { type: 'string' },
          organization: { type: 'string' },
          'session-file': { type: 'string' },
        },
      });
      const sessionFile = values['session-file'];
      if (sessionFile === undefined) throw new Error('pass --session-file <new file in the capture directory>');
      const input = startArgsSchema.parse({
        operator: values.operator,
        device: values.device,
        consent: values.consent,
        reason: values.reason,
        captureSet: values['capture-set'],
        wedgeRisk: values['wedge-risk'],
        organization: values.organization,
      });
      return async (deps) => {
        const result = await startCaptureSessionWithFile(input, deps, () => reserveSessionFile(sessionFile));
        if (result.status === 'refused') return refusal(result);
        process.stderr.write(`[bios-capture-session] started session ${result.record.sessionId} in ${sessionFile}\n`);
        return 0;
      };
    },
  },
  end: {
    prepare(args) {
      const { values } = parseArgs({
        args: [...args],
        strict: true,
        allowPositionals: false,
        options: {
          operator: { type: 'string' },
          'session-file': { type: 'string' },
          outcome: { type: 'string' },
          'start-sha256': { type: 'string' },
          'end-sha256': { type: 'string' },
        },
      });
      const sessionFile = values['session-file'];
      if (sessionFile === undefined) throw new Error('pass --session-file <path written by the start command>');
      const session = readSessionFile(sessionFile);
      const input = endArgsSchema.parse({
        operator: values.operator,
        outcome: values.outcome,
        startSha256: values['start-sha256'],
        endSha256: values['end-sha256'],
      });
      return async (deps) => {
        const result = await endCaptureSession(input, session, deps);
        if (result.status === 'refused') return refusal(result);
        process.stderr.write(
          `[bios-capture-session] ended session ${session.sessionId} with outcome ${input.outcome}\n`,
        );
        return 0;
      };
    },
  },
};

async function main(): Promise<number> {
  const [name, ...rest] = process.argv.slice(2);
  const command = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (command === undefined) {
    process.stderr.write('usage: bios-capture-session.ts start|end --operator <email> ...\n');
    return 2;
  }
  const run = command.prepare(rest);
  const app = await NestFactory.createApplicationContext(BiosCaptureSessionModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    const prisma = app.get(PrismaClient);
    ActiveRecordRegistry.configure(prisma);
    return await run({
      store: { ...prismaCaptureSessionStore(prisma), ...recordCaptureGuards() },
      events: app.get(EventLogService),
      now: () => new Date(),
      newSessionId: () => randomUUID(),
    });
  } finally {
    await app.close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`[bios-capture-session] FATAL: ${getErrorMessage(error)}\n`);
    process.exit(1);
  },
);
