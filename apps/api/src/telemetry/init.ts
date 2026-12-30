// Must stay the first import in main.ts, and imports here must stay @repo/telemetry only — anything else loads before instrumentation and silently escapes tracing.
import { initTelemetry } from '@repo/telemetry';

initTelemetry({
  serviceName: 'brokkr-hub',
  preset: 'hub',
  extraInstrumentations: () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PrismaInstrumentation }: typeof import('@prisma/instrumentation') = require('@prisma/instrumentation');
    return [new PrismaInstrumentation()];
  },
});
