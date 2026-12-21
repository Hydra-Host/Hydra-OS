// Proves a device-model republish is held and deduplicated per model, so a run of saves sweeps its devices once.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_MODEL_REPUBLISH_HOLD_MS, LIVE_OS_CHANGED_JOB } from '../live-os-republish.types';
import { LiveOsRepublisher } from '../live-os-republisher.service';

const MODEL_ID = '33333333-3333-4333-8333-333333333333';
const queue = { add: vi.fn() };

describe('LiveOsRepublisher', () => {
  let republisher: LiveOsRepublisher;

  beforeEach(() => {
    vi.clearAllMocks();
    republisher = new LiveOsRepublisher(queue as never);
  });

  it('holds a device-model job and replaces the held job of the same model on each new save', async () => {
    await republisher.enqueue({ level: 'device-model', deviceModelId: MODEL_ID });

    expect(queue.add).toHaveBeenCalledWith(
      LIVE_OS_CHANGED_JOB,
      { level: 'device-model', deviceModelId: MODEL_ID },
      expect.objectContaining({
        delay: DEVICE_MODEL_REPUBLISH_HOLD_MS,
        deduplication: {
          id: `device-model:${MODEL_ID}`,
          ttl: DEVICE_MODEL_REPUBLISH_HOLD_MS,
          extend: true,
          replace: true,
        },
      }),
    );
  });

  it('runs a zone job at once with no deduplication', async () => {
    await republisher.enqueue({ level: 'zone', zoneId: '22222222-2222-4222-8222-222222222222' });

    const options = queue.add.mock.calls[0]?.[2];
    expect(options).not.toHaveProperty('delay');
    expect(options).not.toHaveProperty('deduplication');
  });
});
