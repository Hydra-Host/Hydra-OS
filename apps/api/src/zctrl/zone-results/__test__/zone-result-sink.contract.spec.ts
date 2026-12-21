// proves the sink provider binds attach and detach to the source methods of the results consumer and nothing else.
import { describe, expect, it, vi } from 'vitest';
import { ZctrlResultsConsumer } from '../../queue/zctrl-results.consumer';
import { ZONE_RESULT_SINK, zoneResultSinkProvider, type ZoneResultSink } from '../zone-result-sink';

const isFactoryProvider = (
  provider: unknown,
): provider is { provide: unknown; useFactory: (consumer: unknown) => ZoneResultSink; inject: unknown[] } =>
  typeof provider === 'object' && provider !== null && 'useFactory' in provider && 'inject' in provider;

describe('zoneResultSinkProvider', () => {
  it('provides the sink token from the results consumer', () => {
    expect(isFactoryProvider(zoneResultSinkProvider)).toBe(true);
    if (!isFactoryProvider(zoneResultSinkProvider)) return;
    expect(zoneResultSinkProvider.provide).toBe(ZONE_RESULT_SINK);
    expect(zoneResultSinkProvider.inject).toEqual([ZctrlResultsConsumer]);
  });

  it('delegates attach and detach to the consumer', async () => {
    if (!isFactoryProvider(zoneResultSinkProvider)) throw new Error('expected a factory provider');
    const attachSource = vi.fn();
    const detachSource = vi.fn().mockResolvedValue(undefined);
    const sink = zoneResultSinkProvider.useFactory({ attachSource, detachSource });
    const source = { label: 'results:z1', prefix: 'z1', queueName: 'inbox', zoneId: 'z1' };

    sink.attach(source);
    await sink.detach('results:z1');

    expect(attachSource).toHaveBeenCalledWith(source);
    expect(detachSource).toHaveBeenCalledWith('results:z1');
  });
});
