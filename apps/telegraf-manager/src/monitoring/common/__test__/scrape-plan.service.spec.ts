import { describe, expect, it } from 'vitest';

import { GpuLayout, defaultVendorHints } from '../device-vendor-hints';
import { buildScrapePlan, extractPoints } from '../scrape-plan.service';

const GPU_PATH = '/redfish/v1/Systems/HGX_Baseboard_0/Processors/GPU_0';

const B300_PROCESSOR_METRICS = {
  Id: 'ProcessorMetrics',
  Oem: {
    Nvidia: {
      DMMAUtilizationPercent: 0.0,
      FP16ActivityPercent: 0.0,
      FP32ActivityPercent: 0.1875,
      FP64ActivityPercent: 0.0,
      HMMAUtilizationPercent: 96.921875,
      IMMAUtilizationPercent: 0.0,
    },
  },
};

describe('buildScrapePlan gpu precision activity', () => {
  it('ships fp32 activity from hgx b300 processor metrics', () => {
    const plan = buildScrapePlan({
      ...defaultVendorHints(),
      gpuLayout: GpuLayout.NVIDIA_HGX,
      gpuCount: 1,
      gpuProcessorPaths: [GPU_PATH],
    });
    const probe = plan.find((p) => p.url === `${GPU_PATH}/ProcessorMetrics`);
    expect(probe).toBeDefined();
    if (!probe) return;

    const points = extractPoints(B300_PROCESSOR_METRICS, probe);
    expect(points.gpu_fp32_activity_percent).toEqual([expect.objectContaining({ value: 0.1875 })]);
    expect(points.gpu_fp16_activity_percent).toEqual([expect.objectContaining({ value: 96.921875 })]);
  });
});

describe('buildScrapePlan chassis power', () => {
  it('reads one whole-system figure when power control lists subsystems too', () => {
    const plan = buildScrapePlan(defaultVendorHints());
    const probe = plan.find((p) => p.url === '/redfish/v1/Chassis/1/Power');
    expect(probe).toBeDefined();
    if (!probe) return;

    const points = extractPoints(
      {
        PowerControl: [
          { Name: 'Server Power Control', PowerConsumedWatts: 1875 },
          { Name: 'CPU Sub-system Power', PowerConsumedWatts: 195 },
          { Name: 'Memory Sub-system Power', PowerConsumedWatts: 88 },
        ],
      },
      probe,
    );
    expect(points.bmc_chassis_power_watts).toEqual([{ value: 1875 }]);
    expect(points.psu_total_power_consumed_watts).toEqual([{ value: 1875 }]);
  });

  it('reads the simulator power resource as the psu total', () => {
    const plan = buildScrapePlan(defaultVendorHints());
    const probe = plan.find((p) => p.url === '/redfish/v1/Chassis/1/Power');
    expect(probe).toBeDefined();
    if (!probe) return;

    const points = extractPoints(
      {
        PowerControl: [
          {
            MemberId: '0',
            Name: 'Chassis Power Control',
            PowerConsumedWatts: 180,
          },
        ],
      },
      probe,
    );
    expect(points.psu_total_power_consumed_watts).toEqual([{ value: 180 }]);
    expect(points.bmc_chassis_power_watts).toEqual([{ value: 180 }]);
  });
});

describe('buildScrapePlan cpu temperature', () => {
  it('reads the socket temp, not the vr or dts readings that ami lists first under the same cpu label', () => {
    const probe = buildScrapePlan(defaultVendorHints()).find((p) => p.url === '/redfish/v1/Chassis/1/Thermal');
    expect(probe).toBeDefined();
    if (!probe) return;

    const points = extractPoints(
      {
        Temperatures: [
          { Name: 'CPU0_VR_Temp', ReadingCelsius: 48 },
          { Name: 'CPU0_Temp', ReadingCelsius: 40 },
          { Name: 'CPU0_DTS_Temp', ReadingCelsius: -66 },
          { Name: 'CPU1 VR Temp', ReadingCelsius: 50 },
          { Name: 'CPU1 Temp', ReadingCelsius: 41 },
        ],
      },
      probe,
    );
    expect(points.cpu_temperature_celsius).toEqual([
      { cpu: '0', value: 40 },
      { cpu: '1', value: 41 },
    ]);
  });
});

describe('buildScrapePlan ami', () => {
  const amiHints = { ...defaultVendorHints(), vendor: 'ami' };

  it('reads whole-system and per-rail psu watts from the untyped sensors ami leaves out of Power', () => {
    const probe = buildScrapePlan(amiHints).find((p) => p.url.startsWith('/redfish/v1/Chassis/1/Sensors'));
    expect(probe).toBeDefined();
    if (!probe) return;

    const points = extractPoints(
      {
        Members: [
          { Name: 'Total_Power', Reading: 3200 },
          { Name: 'GPU_Module_Power', Reading: 2310 },
          { Name: 'PSU0_12V_PIn', Reading: 200 },
          { Name: 'PSU0_12V_POut', Reading: 180 },
          { Name: 'PSU0_54V_PIn', Reading: 340 },
          { Name: 'PSU0_54V_POut', Reading: 320 },
          { Name: 'PSU0_54V_Temp', Reading: 33, ReadingType: 'Temperature' },
        ],
      },
      probe,
    );
    expect(points.bmc_chassis_power_watts).toEqual([{ sensor: 'Total_Power', value: 3200 }]);
    expect(points.psu_input_watts).toEqual([
      { psu: '0_12V', value: 200 },
      { psu: '0_54V', value: 340 },
    ]);
    expect(points.psu_output_watts).toEqual([
      { psu: '0_12V', value: 180 },
      { psu: '0_54V', value: 320 },
    ]);
    expect(points.sensor_psu_watts).toEqual([
      { sensor: 'PSU0_12V_POut', value: 180 },
      { sensor: 'PSU0_54V_POut', value: 320 },
    ]);
  });

  it('adds no sensors collection read for other vendors', () => {
    expect(buildScrapePlan(defaultVendorHints()).some((p) => p.url.includes('/Sensors'))).toBe(false);
  });

  it('reads gpu temp, margin, power and uuid from the graphics controller oem block', () => {
    const plan = buildScrapePlan({ ...amiHints, gpuLayout: GpuLayout.GRAPHICS_CONTROLLER, gpuCount: 1 });
    const probe = plan.find((p) => p.url === '/redfish/v1/Systems/1/GraphicsControllers/GPU0');
    expect(probe).toBeDefined();
    if (!probe) return;

    const points = extractPoints(
      {
        Model: 'NVIDIA B300 SXM6 AC',
        Status: { Health: '', State: 'OK' },
        Oem: {
          Public: { Temperature: 36, TlimitTemp: 52, PowerWatts: 194, GPUUUID: 'gpu-uuid', SMUtilization: '' },
        },
      },
      probe,
    );
    expect(points.gpu_temperature_celsius).toEqual([{ gpu: '0', value: 36 }]);
    expect(points.gpu_temperature_margin_celsius).toEqual([{ gpu: '0', value: 52 }]);
    expect(points.gpu_power_watts).toEqual([{ gpu: '0', value: 194 }]);
    expect(points.gpu_device).toEqual([{ gpu: '0', value: 'gpu-uuid', info: 1 }]);
    expect(points.gpu_health_ok).toBeUndefined();
  });
});

describe('buildScrapePlan dell', () => {
  it('reads gpu memory temp per slot from the same DellGPUSensors read as the core temp', () => {
    const plan = buildScrapePlan({ ...defaultVendorHints(), gpuLayout: GpuLayout.DELL_IDRAC9, gpuCount: 2 });
    const probe = plan.find((p) => p.url === '/redfish/v1/Systems/System.Embedded.1/Oem/Dell/DellGPUSensors');
    expect(probe).toBeDefined();
    if (!probe) return;

    const points = extractPoints(
      {
        Members: [
          {
            DeviceID: 'Video.Slot.28-1',
            MemoryTemperatureCelsius: 34,
            PowerConsumptionmW: 78470,
            PrimaryGPUTemperatureCelsius: 38,
          },
          {
            DeviceID: 'Video.Slot.21-1',
            MemoryTemperatureCelsius: 37,
            PowerConsumptionmW: 80567,
            PrimaryGPUTemperatureCelsius: 38,
          },
        ],
      },
      probe,
    );
    expect(points.gpu_dram_temperature_celsius).toEqual([
      { gpu: '1', value: 34 },
      { gpu: '0', value: 37 },
    ]);
    expect(points.gpu_dram_temperature_celsius?.map((p) => p.gpu)).toEqual(
      points.gpu_temperature_celsius?.map((p) => p.gpu),
    );
  });
});
