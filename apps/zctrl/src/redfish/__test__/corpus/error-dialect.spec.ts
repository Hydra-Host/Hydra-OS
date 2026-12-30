import { describe, expect, it } from 'vitest';

import { classifyRedfishError, type RedfishMessageClass } from '../../transport/message-class.js';
import { transcriptPath } from './corpus-config.js';
import { corpusResolution } from './describe-corpus.js';
import { CORPUS_STACKS } from './stacks.js';
import { Transcript } from './transcript.js';

const LICENSE_GATED_BIOS = {
  error: {
    '@Message.ExtendedInfo': [
      {
        Message: 'Not licensed to perform this request. The following licenses DCMS  were needed',
        MessageArgs: ['DCMS '],
        MessageId: 'Base.v1_4_0.OemLicenseNotPassed',
        RelatedProperties: [''],
        Resolution: 'Please activate at least one license in above message.',
        Severity: 'Warning',
      },
    ],
    Message: 'A general error has occurred. See ExtendedInfo for more information.',
    code: 'Base.v1_4_0.GeneralError',
  },
};

const MISSING_BIOS_SD = {
  error: {
    '@Message.ExtendedInfo': [
      {
        '@odata.type': '#Message.v1_0_8.Message',
        Message: 'The resource at the URI /redfish/v1/Systems/Self/Bios/SD was not found.',
        MessageArgs: ['/redfish/v1/Systems/Self/Bios/SD'],
        MessageId: 'Base.1.5.ResourceMissingAtURI',
        Resolution: 'Place a valid resource at the URI or correct the URI and resubmit the request.',
        Severity: 'Critical',
      },
    ],
    code: 'Base.1.5.ResourceMissingAtURI',
    message: 'The resource at the URI /redfish/v1/Systems/Self/Bios/SD was not found.',
  },
};

const MISSING_HGX_MANAGER = {
  error: {
    '@Message.ExtendedInfo': [
      {
        '@odata.type': '#Message.v1_0_8.Message',
        Message: "The resource at the URI '/redfish/v1/Managers/HGX_BMC_0' was not found.",
        MessageArgs: ['/redfish/v1/Managers/HGX_BMC_0'],
        MessageId: 'Base.1.12.ResourceMissingAtURI',
        Resolution: 'Place a valid resource at the URI or correct the URI and resubmit the request.',
        Severity: 'Critical',
      },
    ],
    code: 'Base.1.12.ResourceMissingAtURI',
    message: "The resource at the URI '/redfish/v1/Managers/HGX_BMC_0' was not found.",
  },
};

const INSUFFICIENT_PRIVILEGE = {
  error: {
    '@Message.ExtendedInfo': [
      {
        '@odata.type': '#Message.v1_0_8.Message',
        Message:
          'There are insufficient privileges for the account or credentials associated with the current session to perform the requested /redfish/v1/Systems/Self/Bios/Actions/Bios.ChangePassword operation at GET.',
        MessageArgs: ['/redfish/v1/Systems/Self/Bios/Actions/Bios.ChangePassword', 'GET'],
        MessageId: 'Security.1.0.InsufficientPrivilege',
        Resolution:
          'Either abandon the operation or change the associated access rights and resubmit the request if the operation failed.',
        Severity: 'Critical',
      },
    ],
    code: 'Security.1.0.InsufficientPrivilege',
    message:
      'There are insufficient privileges for the account or credentials associated with the current session to perform the requested /redfish/v1/Systems/Self/Bios/Actions/Bios.ChangePassword operation at GET.',
  },
};

const ILO4_MESSAGE_ID_ONLY = {
  Messages: [
    { MessageArgs: ['/redfish/v1/Managers/1/Actions/Manager.Reset'], MessageID: 'Base.0.10.ResourceMissingAtURI' },
  ],
  Type: 'ExtendedError.1.0.0',
  error: {
    '@Message.ExtendedInfo': [
      { MessageArgs: ['/redfish/v1/Managers/1/Actions/Manager.Reset'], MessageID: 'Base.0.10.ResourceMissingAtURI' },
    ],
    code: 'iLO.0.10.ExtendedInfo',
    message: 'See @Message.ExtendedInfo for more information.',
  },
};

describe('error dialect: corpus bodies', () => {
  it('classifies the license-gated Bios of supermicro/SYS-4029GP-TRT2 (BIOS 4.0, BMC 6.64) as licenseGated', () => {
    expect(classifyRedfishError(LICENSE_GATED_BIOS)).toEqual({
      messageIds: ['Base.v1_4_0.OemLicenseNotPassed'],
      messageClass: 'licenseGated',
    });
  });

  it('classifies the missing /Bios/SD of ami-megarac (BIOS P3.50, BMC 1.23.0) as notFound', () => {
    expect(classifyRedfishError(MISSING_BIOS_SD).messageClass).toBe('notFound');
  });

  it('classifies the HGX_BMC_0 manager body of ami-megarac/HPE Cray XD670 (BMC 1.20.00) as notFound', () => {
    expect(classifyRedfishError(MISSING_HGX_MANAGER).messageClass).toBe('notFound');
  });

  it('classifies InsufficientPrivilege on ami-megarac/HPE Cray XD670 (BMC 1.20.00) as authorization', () => {
    const classification = classifyRedfishError(INSUFFICIENT_PRIVILEGE);
    expect(classification.messageClass).toBe('authorization');
    expect(classification.messageClass).not.toBe('notFound');
  });

  it('classifies a MessageID-only body of ilo4/ProLiant DL360 Gen9 (iLO 4 v2.80) as notFound', () => {
    expect(classifyRedfishError(ILO4_MESSAGE_ID_ONLY)).toEqual({
      messageIds: ['Base.0.10.ResourceMissingAtURI'],
      messageClass: 'notFound',
    });
  });
});

function sampleFiles(samplesDir: string): string[] {
  return CORPUS_STACKS.map((stack) => transcriptPath(samplesDir, stack.vendor, stack.controller, stack.model));
}

const resolution = corpusResolution();
const samplesDir = resolution.status === 'present' ? resolution.samplesDir : null;

describe.skipIf(samplesDir === null)('error dialect: full off-repo corpus', () => {
  it('classifies all 1,674 error bodies by their first classified message', async () => {
    const counts = new Map<RedfishMessageClass, number>();
    for (const file of sampleFiles(samplesDir ?? '')) {
      const transcript = await Transcript.load(file);
      for (const endpoint of transcript.endpoints()) {
        const document = transcript.document(endpoint);
        if (document === undefined || !('error' in document)) continue;
        const { messageClass } = classifyRedfishError(document);
        counts.set(messageClass, (counts.get(messageClass) ?? 0) + 1);
      }
    }

    expect(Object.fromEntries(counts)).toEqual({
      methodNotAllowed: 1335,
      notFound: 303,
      licenseGated: 23,
      authorization: 2,
      serviceUnavailable: 2,
      internal: 4,
      invalidRequest: 4,
      unclassified: 1,
    });
  });
});
