import type { Pdu } from '@repo/api-client';
import { type DeviceCoreExtras, presentDeviceCore } from '@repo/device-domain';
import type { PduAggregate } from './pdu.record';

export class PduPresenter {
  static toResponse(data: PduAggregate, { tags, cables }: DeviceCoreExtras): Pdu {
    return {
      deviceId: data.id,
      name: data.name,
      nickname: data.nickname,
      powerStatus: data.pdu.powerStatus,
      outletCount: data.pdu.outletCount,
      ratedAmperage: data.pdu.ratedAmperage,
      voltageType: data.pdu.voltageType,
      switchable: data.pdu.switchable,
      ...presentDeviceCore(data, tags, cables),
      deletedAt: data.deletedAt,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }
}
