import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderNetworkPlanResult } from '../../network-plan';
import { CORPUS_PHASES, expectedNetplan, findCorpusLeaks, loadCorpus } from './corpus-fixture';

// Each fixture is a real device's context, anonymized, with the exact netplan it must render to. corpus/README.md
// lists the scenarios and how to capture more.
const corpus = loadCorpus(join(__dirname, 'corpus'));

describe('netplan corpus', () => {
  it('has fixtures', () => {
    expect(corpus.length).toBeGreaterThan(0);
  });

  describe.each(corpus)('$name', ({ fixture }) => {
    it.each(CORPUS_PHASES)('renders the %s netplan exactly', (phase) => {
      expect(renderNetworkPlanResult(fixture.context, phase).yaml).toBe(expectedNetplan(fixture, phase));
    });
  });
});

describe('netplan corpus fixtures carry no real data', () => {
  it.each(corpus.map(({ name, text }) => [name, text]))('%s', (_name, text) => {
    expect(findCorpusLeaks(JSON.parse(text))).toEqual([]);
  });

  it('flags real addresses, MACs, UUIDs, names and identity fields', () => {
    const leaks = findCorpusLeaks({
      device: { name: 'gpu-node-17', serial: 'X1' },
      interfaces: [{ name: 'eno1', enabled: true, macAddress: 'b8:3f:d2:00:00:01' }],
      address: '198.51.100.7/24',
      id: 'c6b81dec-ed81-4b80-970d-182ae445cf7b',
      v6: '2606:2800:220:1::1/64',
      note: 'node.example.com',
    });
    expect(leaks).toHaveLength(7);
  });

  it('accepts the fake ranges and the renderer constants', () => {
    const leaks = findCorpusLeaks({
      device: { name: 'device-1' },
      interfaces: [{ name: 'eno1', enabled: true, macAddress: '02:00:00:00:00:01' }],
      addresses: ['100.64.0.2/28', '10.128.0.2/24', '172.24.0.3/21', '192.168.128.9/24', '2001:db8::1/64'],
      routes: ['0.0.0.0/0', '10.0.0.0/8', '10.0.0.0/12 via 10.2.0.1', '1.1.1.1', '8.8.8.8'],
      id: '00000000-0000-4000-8000-000000000001',
      tag: { slug: 'north-south', name: 'north-south' },
    });
    expect(leaks).toEqual([]);
  });
});
