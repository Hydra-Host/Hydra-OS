import { isRecord } from '@repo/utils';

import type { JsonRecord, RedfishHttpResponse, RedfishRequester } from '../../vendor/base/base.js';
import { RedfishDevice } from '../../vendor/base/base.js';
import { RedfishBiosHandler } from '../../vendor/base/bios.js';
import { RedfishBootHandler } from '../../vendor/base/boot.js';
import { RedfishDiscoveryHandler } from '../../vendor/base/discovery.js';
import { ReplaySession, Transcript } from './transcript.js';

export interface ReplayOptions {
  writeResponse?: JsonRecord;
  session?: ReplaySession;
}

export function endpointOf(url: string): string {
  const scheme = url.indexOf('://');
  if (scheme === -1) return url;
  const slash = url.indexOf('/', scheme + 3);
  return slash === -1 ? '/' : url.slice(slash);
}

export function transcriptRequester(
  transcript: Transcript,
  options: ReplayOptions = {},
): { requester: RedfishRequester; session: ReplaySession } {
  const session = options.session ?? new ReplaySession();
  const writeResponse = options.writeResponse ?? {};
  const requester: RedfishRequester = (params) => {
    const endpoint = endpointOf(params.url);
    const method = params.method.toUpperCase();
    if (method !== 'GET') {
      const payload: unknown = params.body === null ? {} : JSON.parse(params.body);
      session.recordWrite({ method, endpoint, payload: isRecord(payload) ? payload : {} });
      return Promise.resolve(jsonResponse(200, writeResponse));
    }
    const hit = transcript.resolve(endpoint);
    session.record(endpoint, hit.outcome);
    return Promise.resolve(jsonResponse(hit.outcome === 'missed' ? 404 : 200, hit.value));
  };
  return { requester, session };
}

function jsonResponse(status: number, value: unknown): RedfishHttpResponse {
  return { status, text: JSON.stringify(value), headers: { 'content-type': 'application/json' } };
}

export interface ReplayedDevice {
  device: RedfishDevice;
  session: ReplaySession;
  requester: RedfishRequester;
  discovery: RedfishDiscoveryHandler;
  boot: RedfishBootHandler;
  bios: RedfishBiosHandler;
}

export function replayDevice(transcript: Transcript, options: ReplayOptions = {}): ReplayedDevice {
  const { requester, session } = transcriptRequester(transcript, options);
  const device = new RedfishDevice('corpus-job', 'corpus-device', '127.0.0.1', 'u', 'p');
  return {
    device,
    session,
    requester,
    discovery: new RedfishDiscoveryHandler(device, 'corpus-job', requester),
    boot: new RedfishBootHandler(device, 'corpus-job', requester),
    bios: new RedfishBiosHandler(device, 'corpus-job', requester),
  };
}

export async function replayDiscovery(transcript: Transcript, options: ReplayOptions = {}): Promise<ReplayedDevice> {
  const replayed = replayDevice(transcript, options);
  await replayed.discovery.discover();
  return replayed;
}
