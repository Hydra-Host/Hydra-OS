export const FRU_BLANK_TREE = {
  '/redfish': { v1: '/redfish/v1/' },
  '/redfish/v1/': { Oem: { Public: { Manufacturer: 'NULL' } }, Systems: { '@odata.id': '/redfish/v1/Systems' } },
  '/redfish/v1/Systems': { Members: [{ '@odata.id': '/redfish/v1/Systems/1' }] },
  '/redfish/v1/Systems/1': {
    Manufacturer: 'NULL',
    Model: 'NULL',
    Bios: { '@odata.id': '/redfish/v1/Systems/1/Bios' },
    Links: {
      ManagedBy: [{ '@odata.id': '/redfish/v1/Managers/1' }],
      Chassis: [{ '@odata.id': '/redfish/v1/Chassis/1' }],
    },
  },
  '/redfish/v1/Managers/1': {
    Model: 'OpenBmc',
    FirmwareVersion: '2.01.e1(2025-05-12 06:45:47)',
    Oem: { OpenBmc: {}, Public: {} },
  },
  '/redfish/v1/Systems/1/Bios': { Attributes: { AMITSESetup: 'Enabled', IntelSetup: 'Enabled' } },
};
