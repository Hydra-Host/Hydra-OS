import { describe, expect, it, vi } from 'vitest';

import { committedExchangeSchema } from '../../../../src/redfish/__test__/corpus/capture-fixture.js';
import type { RedfishHttpResponse, RedfishRequester, RedfishRequestParams } from '../../../../src/redfish/index.js';
import { captureRequestBody, recordingRequester } from '../recording-requester.js';

const DOCUMENTS: Readonly<Record<string, unknown>> = {
  '/redfish/v1': { Vendor: 'AMI', Systems: { '@odata.id': '/redfish/v1/Systems' } },
  '/redfish/v1/Systems/Self/Bios': { Attributes: { BootMode: 'Uefi' } },
  '/redfish/v1/AccountService/Accounts/2': { Members: [] },
};

function params(overrides: Partial<RedfishRequestParams> = {}): RedfishRequestParams {
  return {
    url: 'https://192.0.2.10:443/redfish/v1/Systems/Self/Bios?$select=Attributes',
    method: 'GET',
    headers: { Accept: 'application/json', Authorization: 'Basic cm9vdDpjYWx2aW4=' },
    username: 'root',
    password: 'calvin',
    body: null,
    timeoutS: 60,
    ...overrides,
  };
}

function dumpRequester(): RedfishRequester {
  return (request) => {
    const document = DOCUMENTS[new URL(request.url).pathname];
    const reply: RedfishHttpResponse =
      document === undefined
        ? { status: 404, text: JSON.stringify({ error: { code: 'Base.1.12.ResourceMissingAtURI' } }), headers: {} }
        : {
            status: 200,
            text: JSON.stringify(document),
            headers: { ETag: 'W/"3"', 'Set-Cookie': 'QSESSIONID=abc', 'WWW-Authenticate': 'Basic', Server: 'AMI' },
          };
    return Promise.resolve(reply);
  };
}

describe('captureRequestBody', () => {
  it('keeps a JSON body and records none for a GET', () => {
    expect(captureRequestBody(params())).toEqual({ kind: 'none' });
    expect(captureRequestBody(params({ method: 'PATCH', body: '{"Attributes":{"BootMode":"Uefi"}}' }))).toEqual({
      kind: 'json',
      value: { Attributes: { BootMode: 'Uefi' } },
    });
  });

  it('replaces a multipart body with its part names, sizes and digests', () => {
    const body = [
      '--XyZ',
      'Content-Disposition: form-data; name="UpdateParameters"',
      'Content-Type: application/json',
      '',
      '{"Targets":[]}',
      '--XyZ',
      'Content-Disposition: form-data; name="UpdateFile"; filename="bios.bin"',
      'Content-Type: application/octet-stream',
      '',
      'BINARYPAYLOAD',
      '--XyZ--',
      '',
    ].join('\r\n');

    const captured = captureRequestBody(
      params({ method: 'POST', body, headers: { 'Content-Type': 'multipart/form-data; boundary=XyZ' } }),
    );

    expect(captured).toMatchObject({
      kind: 'digest',
      contentType: 'multipart/form-data; boundary=XyZ',
      bytes: Buffer.byteLength(body),
      parts: [
        { name: 'UpdateParameters', bytes: 14 },
        { name: 'UpdateFile', bytes: 13 },
      ],
    });
    expect(JSON.stringify(captured)).not.toContain('BINARYPAYLOAD');
    expect(JSON.stringify(captured)).not.toContain('Targets');
  });

  it('replaces an octet-stream or non-JSON body with a digest', () => {
    expect(
      captureRequestBody(
        params({ method: 'POST', body: 'raw-image', headers: { 'content-type': 'application/octet-stream' } }),
      ),
    ).toMatchObject({ kind: 'digest', parts: [], bytes: 9 });
    expect(captureRequestBody(params({ method: 'POST', body: 'not json' }))).toMatchObject({
      kind: 'digest',
      parts: [],
    });
  });
});

describe('recordingRequester', () => {
  it('records method, path, status, allowlisted headers and body, never credentials or request headers', async () => {
    const recording = recordingRequester(dumpRequester());

    const reply = await recording.requester(params());

    expect(reply.status).toBe(200);
    expect(recording.exchanges).toEqual([
      {
        method: 'GET',
        path: '/redfish/v1/Systems/Self/Bios?$select=Attributes',
        request: { kind: 'none' },
        response: {
          kind: 'answered',
          status: 200,
          headers: { ETag: 'W/"3"' },
          body: { kind: 'json', value: { Attributes: { BootMode: 'Uefi' } } },
        },
      },
    ]);
    expect(committedExchangeSchema.array().parse(recording.exchanges)).toEqual(recording.exchanges);
    const serialized = JSON.stringify(recording.exchanges);
    expect(serialized).not.toContain('calvin');
    expect(serialized).not.toContain('cm9vdDpjYWx2aW4=');
    expect(serialized).not.toContain('192.0.2.10');
    expect(serialized).not.toContain('QSESSIONID');
  });

  it('keeps the allowlisted response headers and drops every other one', async () => {
    const headers = {
      ETag: 'W/"1"',
      Location: '/redfish/v1/TaskService/Tasks/1',
      'Retry-After': '5',
      'OData-Version': '4.0',
      Allow: 'GET, PATCH',
      Link: '</redfish/v1/x>; rel=describedby',
      'Content-Type': 'application/json',
      'Set-Cookie': 'QSESSIONID=abc',
      'WWW-Authenticate': 'Basic',
      'X-Auth-Token': 'tok',
      Server: 'AMI',
    };
    const recording = recordingRequester(() => Promise.resolve({ status: 202, text: '{}', headers }));

    await recording.requester(params({ method: 'PATCH', body: '{"Attributes":{}}' }));

    expect(recording.exchanges[0]?.response).toEqual({
      kind: 'answered',
      status: 202,
      headers: {
        ETag: 'W/"1"',
        Location: '/redfish/v1/TaskService/Tasks/1',
        'Retry-After': '5',
        'OData-Version': '4.0',
        Allow: 'GET, PATCH',
        Link: '</redfish/v1/x>; rel=describedby',
        'Content-Type': 'application/json',
      },
      body: { kind: 'json', value: {} },
    });
  });

  it('forwards a never-allowlisted request and records nothing', async () => {
    const inner = vi.fn(dumpRequester());
    const recording = recordingRequester(inner);

    const reply = await recording.requester(
      params({ url: 'https://192.0.2.10:443/redfish/v1/AccountService/Accounts/2' }),
    );

    expect(reply.status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(recording.exchanges).toEqual([]);
  });

  it.each([
    '/redfish/v1/SessionService?$expand=.',
    '/redfish/v1/SessionService/?$expand=.',
    '/redfish/v1/SessionService#Sessions',
    '/redfish/v1/AccountService?$expand=*($levels=1)',
    '/redfish/v1/AccountService?$select=Accounts#Accounts',
    '/redfish/v1/CertificateService?$select=CertificateLocations',
    '/redfish/v1/LicenseService?$expand=.',
    '/redfish/v1/Managers/1/NetworkProtocol?$select=SNMP',
    '/redfish/v1/Managers/1/NetworkProtocol/?$select=SNMP',
    '/redfish/v1/Managers/1/SNMP?$top=1',
    '/redfish/v1/Managers/1/LicenseManager?$expand=.',
    '/redfish/v1/EventService/Subscriptions?$expand=.',
    '/redfish/v1/Managers/1/LogServices/Sel/Entries?$top=5',
    '/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/DellAttributes/iDRAC.Embedded.1?$select=Attributes',
  ])('forwards the never-allowlisted %s and records nothing', async (path) => {
    const inner = vi.fn<RedfishRequester>(() => Promise.resolve({ status: 200, text: '{"Secret":"s"}', headers: {} }));
    const recording = recordingRequester(inner);

    const reply = await recording.requester(params({ url: `https://192.0.2.10:443${path}` }));

    expect(reply.status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(recording.exchanges).toEqual([]);
  });

  it('records the transport cause and rethrows the error', async () => {
    const error = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const recording = recordingRequester(() => Promise.reject(error));

    await expect(recording.requester(params())).rejects.toBe(error);
    expect(recording.exchanges[0]?.response).toEqual({ kind: 'unreachable', cause: 'reset' });
  });
});
