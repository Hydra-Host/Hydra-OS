import { describe, expect, it } from 'vitest';
import { deviceModelsRoutes } from '../contract/device-models';
import { manufacturersRoutes } from '../contract/manufacturers';
import { ErrorResponseSchema } from '../schemas/responses';

describe('manufacturer and device-model write contracts', () => {
  it('declares 403 on manufacturer writes and not on reads', () => {
    expect(manufacturersRoutes.createManufacturer.responses[403]).toBe(ErrorResponseSchema);
    expect(manufacturersRoutes.updateManufacturer.responses[403]).toBe(ErrorResponseSchema);
    expect(manufacturersRoutes.deleteManufacturer.responses[403]).toBe(ErrorResponseSchema);
    expect(403 in manufacturersRoutes.listManufacturers.responses).toBe(false);
    expect(403 in manufacturersRoutes.getManufacturer.responses).toBe(false);
  });

  it('declares 403 on device-model writes and not on reads', () => {
    expect(deviceModelsRoutes.createDeviceModel.responses[403]).toBe(ErrorResponseSchema);
    expect(deviceModelsRoutes.updateDeviceModel.responses[403]).toBe(ErrorResponseSchema);
    expect(deviceModelsRoutes.deleteDeviceModel.responses[403]).toBe(ErrorResponseSchema);
    expect(403 in deviceModelsRoutes.listDeviceModels.responses).toBe(false);
    expect(403 in deviceModelsRoutes.getDeviceModel.responses).toBe(false);
  });
});
