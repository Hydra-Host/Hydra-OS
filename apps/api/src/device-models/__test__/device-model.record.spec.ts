import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { UpdateDeviceModelRequestSchema } from '@repo/api-client';
import { Airflow, DeviceRole, Prisma } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceModelPresenter } from '../device-model.presenter';
import { DeviceModelRecord } from '../device-model.record';

const manufacturer = {
  id: 'mfr-1',
  name: 'Dell',
  slug: 'dell',
  description: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const row = {
  id: 'dm-1',
  manufacturerId: 'mfr-1',
  manufacturer: { id: 'mfr-1', name: 'Dell' },
  model: 'PowerEdge R760',
  slug: 'dell-poweredge-r760',
  formFactor: '2U',
  description: null,
  isFullDepth: true,
  heightU: 2,
  maxPowerW: 1400,
  airflow: null,
  _count: { devices: 4 },
  createdAt: new Date(),
  updatedAt: new Date(),
};
const include = {
  manufacturer: { select: { id: true, name: true } },
  _count: { select: { devices: { where: { deletedAt: null, supplierId: 'org-1' } } } },
};

describe('DeviceModelRecord', () => {
  const deviceModel = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const manufacturerDelegate = { findUnique: vi.fn() };
  const device = { groupBy: vi.fn(), count: vi.fn(), updateMany: vi.fn() };
  const client = {
    deviceModel,
    manufacturer: manufacturerDelegate,
    device,
    $transaction: vi.fn((run: (tx: unknown) => Promise<unknown>) => run(client)),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest(client, () => ({
      organizationId: 'org-1',
      system: true,
    }));
  });

  it('lists sorted by manufacturer then model with the nested manufacturer and caller-scoped device count', async () => {
    deviceModel.findMany.mockResolvedValue([row]);
    deviceModel.count.mockResolvedValue(1);

    const result = await DeviceModelRecord.listPaginated({ page: 1, manufacturerId: 'mfr-1', search: 'r760' });

    const args = deviceModel.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ manufacturer: { name: 'asc' } }, { model: 'asc' }, { id: 'asc' }]);
    expect(args.include).toEqual(include);
    expect(args.where.AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { manufacturer: { name: { contains: 'r760', mode: 'insensitive' } } },
            { model: { contains: 'r760', mode: 'insensitive' } },
            { slug: { contains: 'r760', mode: 'insensitive' } },
          ],
        },
        { manufacturerId: 'mfr-1' },
      ]),
    );
    expect(result.data[0].data.manufacturer).toEqual({ id: 'mfr-1', name: 'Dell' });
  });

  it('404s on a missing model', async () => {
    deviceModel.findFirst.mockResolvedValue(null);

    await expect(DeviceModelRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
  });

  it('creates against an existing manufacturer and derives the slug from its name', async () => {
    manufacturerDelegate.findUnique.mockResolvedValue(manufacturer);
    deviceModel.findFirst.mockResolvedValue(null);
    deviceModel.create.mockResolvedValue(row);

    await DeviceModelRecord.createOne({ manufacturerId: 'mfr-1', model: 'PowerEdge R760' });

    expect(deviceModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ manufacturerId: 'mfr-1', model: 'PowerEdge R760', slug: 'dell-poweredge-r760' }),
      include,
    });
  });

  it('passes airflow through on create and leaves a null airflow unset', async () => {
    manufacturerDelegate.findUnique.mockResolvedValue(manufacturer);
    deviceModel.create.mockResolvedValue(row);

    await DeviceModelRecord.createOne({ manufacturerId: 'mfr-1', model: 'R760', airflow: Airflow.FrontToRear });
    await DeviceModelRecord.createOne({ manufacturerId: 'mfr-1', model: 'R760', airflow: null });

    expect(deviceModel.create.mock.calls[0][0].data.airflow).toBe(Airflow.FrontToRear);
    expect(deviceModel.create.mock.calls[1][0].data.airflow).toBeUndefined();
  });

  it('404s a create against an unknown manufacturer and 409s a duplicate model', async () => {
    manufacturerDelegate.findUnique.mockResolvedValueOnce(null);
    await expect(DeviceModelRecord.createOne({ manufacturerId: 'nope', model: 'X' })).rejects.toThrow(
      NotFoundException,
    );

    manufacturerDelegate.findUnique.mockResolvedValueOnce(manufacturer);
    deviceModel.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' }),
    );
    await expect(DeviceModelRecord.createOne({ manufacturerId: 'mfr-1', model: 'PowerEdge R760' })).rejects.toThrow(
      ConflictException,
    );
  });

  it('re-derives the slug only when the manufacturer or model changes', async () => {
    deviceModel.findFirst.mockResolvedValueOnce(row);
    manufacturerDelegate.findUnique.mockResolvedValue({ ...manufacturer, id: 'mfr-2', name: 'Supermicro' });
    deviceModel.update.mockResolvedValue(row);

    await DeviceModelRecord.updateById('dm-1', { manufacturerId: 'mfr-2' });
    expect(deviceModel.update.mock.calls[0][0].data).toEqual({
      manufacturerId: 'mfr-2',
      slug: 'supermicro-poweredge-r760',
    });

    deviceModel.findFirst.mockResolvedValueOnce(row);
    await DeviceModelRecord.updateById('dm-1', { heightU: 1 });
    expect(deviceModel.update.mock.calls[1][0].data).toEqual({ heightU: 1 });
  });

  it('sets, clears and omits airflow on update', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    deviceModel.update.mockResolvedValue(row);

    await DeviceModelRecord.updateById('dm-1', { airflow: Airflow.RearToFront });
    await DeviceModelRecord.updateById('dm-1', { airflow: null });
    await DeviceModelRecord.updateById('dm-1', { heightU: 1 });

    expect(deviceModel.update.mock.calls[0][0].data).toEqual({ airflow: Airflow.RearToFront });
    expect(deviceModel.update.mock.calls[1][0].data).toEqual({ airflow: null });
    expect(deviceModel.update.mock.calls[2][0].data.airflow).toBeUndefined();
  });

  it('writes only the request schema fields and the slug on update', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    manufacturerDelegate.findUnique.mockResolvedValue(manufacturer);
    deviceModel.update.mockResolvedValue(row);
    const input = {
      manufacturerId: 'mfr-1',
      model: 'PowerEdge R770',
      formFactor: '1U',
      description: 'dense',
      isFullDepth: false,
      heightU: 1,
      maxPowerW: 800,
      airflow: Airflow.FrontToRear,
      id: 'dm-forged',
      frontImageUrl: 'https://forged.example/front.png',
      createdAt: new Date(0),
    };

    await DeviceModelRecord.updateById('dm-1', input);

    const { data } = deviceModel.update.mock.calls[0][0];
    expect(Object.keys(data).sort()).toEqual([...Object.keys(UpdateDeviceModelRequestSchema.shape), 'slug'].sort());
    expect(data).toEqual({
      manufacturerId: 'mfr-1',
      model: 'PowerEdge R770',
      slug: 'dell-poweredge-r770',
      formFactor: '1U',
      description: 'dense',
      isFullDepth: false,
      heightU: 1,
      maxPowerW: 800,
      airflow: Airflow.FrontToRear,
    });
  });

  it('leaves every omitted field unset on update', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    deviceModel.update.mockResolvedValue(row);

    await DeviceModelRecord.updateById('dm-1', {});

    const { data } = deviceModel.update.mock.calls[0][0];
    expect(Object.values(data).every((value) => value === undefined)).toBe(true);
  });

  it('clears each nullable field that an update sets to null', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    deviceModel.update.mockResolvedValue(row);

    await DeviceModelRecord.updateById('dm-1', {
      formFactor: null,
      description: null,
      heightU: null,
      maxPowerW: null,
      airflow: null,
    });

    expect(deviceModel.update.mock.calls[0][0].data).toEqual({
      formFactor: null,
      description: null,
      heightU: null,
      maxPowerW: null,
      airflow: null,
    });
  });

  it('detaches soft-deleted devices and deletes an unused model in one transaction', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    device.count.mockResolvedValue(0);

    await DeviceModelRecord.deleteById('dm-1');

    expect(device.count).toHaveBeenCalledWith({ where: { deviceModelId: 'dm-1', deletedAt: null } });
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(device.updateMany).toHaveBeenCalledWith({
      where: { deviceModelId: 'dm-1', deletedAt: { not: null } },
      data: { deviceModelId: null },
    });
    expect(deviceModel.delete).toHaveBeenCalledWith({ where: { id: 'dm-1' } });
  });

  it('refuses to delete a model that live devices of any org still use', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    device.count.mockResolvedValue(2);

    await expect(DeviceModelRecord.deleteById('dm-1')).rejects.toThrow(
      new ConflictException(
        'Dell PowerEdge R760 is used by 2 device(s); move them to another model before deleting it',
      ),
    );
    expect(client.$transaction).not.toHaveBeenCalled();
  });

  it('reports a device assigned while the delete ran as in use', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    device.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    client.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(DeviceModelRecord.deleteById('dm-1')).rejects.toThrow(
      new ConflictException(
        'Dell PowerEdge R760 is used by 1 device(s); move them to another model before deleting it',
      ),
    );
  });

  it('reports a delete the foreign key refused as a conflict even when the racing device is gone', async () => {
    deviceModel.findFirst.mockResolvedValue(row);
    device.count.mockResolvedValue(0);
    client.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(DeviceModelRecord.deleteById('dm-1')).rejects.toThrow(
      new ConflictException('Dell PowerEdge R760 was assigned to a device while it was being deleted; try again'),
    );
  });

  it('counts the caller-supplied live devices of a model per role', async () => {
    device.groupBy.mockResolvedValue([
      { role: DeviceRole.PDU, _count: { _all: 3 } },
      { role: DeviceRole.Switch, _count: { _all: 2 } },
    ]);

    const counts = await DeviceModelRecord.devicesByRole('dm-1');

    expect(device.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { deletedAt: null, supplierId: 'org-1', deviceModelId: 'dm-1' } }),
    );
    expect(counts).toEqual([
      { role: DeviceRole.Switch, count: 2 },
      { role: DeviceRole.PDU, count: 3 },
    ]);
  });

  it('presents the airflow', () => {
    const record = DeviceModelRecord.fromRow({ ...row, airflow: Airflow.FrontToRear });

    expect(DeviceModelPresenter.toResponse(record).airflow).toBe(Airflow.FrontToRear);
  });
});
