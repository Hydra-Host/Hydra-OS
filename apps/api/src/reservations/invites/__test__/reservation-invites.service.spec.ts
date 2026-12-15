import { LifecycleGateRejection } from '@hydrahost/plugin-sdk';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CreateReservationInviteRequest, DeviceReservationInvite } from '@repo/api-client';
import { BillingFrequency } from '@repo/database';
import { ContractType } from '@repo/utils';
import { ContextService } from 'src/common/context/context.service';
import { EmailQueueService } from 'src/email/email-queue.service';
import { InventoryRecord } from 'src/inventory/inventory.record';
import { GateUnavailableError, HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReservationInvitePresenter } from '../reservation-invite.presenter';
import {
  type ReservationInviteAggregate,
  ReservationInviteNotActiveException,
  ReservationInviteRecord,
} from '../reservation-invite.record';
import { ReservationInvitesService } from '../reservation-invites.service';

const SUPPLIER_ORG = 'supplier-org-1';
const DEVICE_ID = 'device-1';

const dto: CreateReservationInviteRequest = {
  inviterEmail: 'supplier@example.com',
  inviteeEmail: 'buyer@example.com',
  organizationId: SUPPLIER_ORG,
  price: 100,
  billingFrequency: BillingFrequency.WEEKLY,
  dateExpires: new Date('2027-01-01T00:00:00Z'),
  deviceIds: [DEVICE_ID],
};

const createdInvite: DeviceReservationInvite = {
  id: 'invite-1',
  deviceIds: [DEVICE_ID],
  inviteeEmail: dto.inviteeEmail,
  inviterEmail: dto.inviterEmail,
  inviteeOrganizationId: null,
  price: dto.price,
  billingFrequency: dto.billingFrequency,
  manualBilling: false,
  interruptibleNoticePeriod: null,
  notes: null,
  dateAccepted: null,
  dateCreated: new Date('2026-09-01T00:00:00Z'),
  dateDeleted: null,
  dateUpdated: null,
  dateExpires: dto.dateExpires,
  organizationId: SUPPLIER_ORG,
  reservationId: null,
  listing: null,
};

describe('ReservationInvitesService.createReservationInviteAsASupplyCustomer', () => {
  const contextService = {
    requirePermission: vi.fn(),
    email: dto.inviterEmail,
    organizationId: SUPPLIER_ORG,
    requireIdentity: { organizationId: SUPPLIER_ORG },
  };
  const emailQueue = { enqueueBestEffort: vi.fn().mockResolvedValue(undefined) };
  const gateBus = { runGate: vi.fn().mockResolvedValue(undefined) };

  let service: ReservationInvitesService;

  beforeEach(async () => {
    vi.clearAllMocks();
    gateBus.runGate.mockResolvedValue(undefined);
    vi.spyOn(InventoryRecord, 'findAvailableForInviteById').mockResolvedValue({
      server: { isInterruptible: false },
    } as never);
    vi.spyOn(ReservationInviteRecord, 'findDevicesByIds').mockResolvedValue([
      { id: DEVICE_ID, supplierId: SUPPLIER_ORG },
    ]);
    vi.spyOn(ReservationInviteRecord, 'createInviteWithDeviceLinks').mockResolvedValue({
      id: 'invite-1',
      inviterEmail: dto.inviterEmail,
      inviteeEmail: dto.inviteeEmail,
      dateExpires: dto.dateExpires,
    } as never);
    vi.spyOn(ReservationInvitePresenter, 'toFullResponse').mockReturnValue(createdInvite);

    const moduleRef = await Test.createTestingModule({
      providers: [
        ReservationInvitesService,
        { provide: ContextService, useValue: contextService },
        { provide: EmailQueueService, useValue: emailQueue },
        { provide: HostPluginGateBus, useValue: gateBus },
      ],
    }).compile();
    service = moduleRef.get(ReservationInvitesService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('authorizes the supplier before creating the invite', async () => {
    await expect(service.createReservationInviteAsASupplyCustomer(DEVICE_ID, dto)).resolves.toEqual(createdInvite);

    expect(gateBus.runGate).toHaveBeenCalledWith('reservation.invite.authorize', {
      supplierOrganizationId: SUPPLIER_ORG,
    });
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).toHaveBeenCalled();
    expect(emailQueue.enqueueBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'reservationInvite', emails: ['buyer@example.com'] }),
      { jobId: 'reservation-invite-invite-1' },
    );
  });

  it.each([null, ''])('does not enqueue when the invitee email is %j', async (inviteeEmail) => {
    vi.spyOn(ReservationInviteRecord, 'createInviteWithDeviceLinks').mockResolvedValue({
      id: 'invite-1',
      inviterEmail: dto.inviterEmail,
      inviteeEmail,
      dateExpires: dto.dateExpires,
    } as never);

    await expect(service.createReservationInviteAsASupplyCustomer(DEVICE_ID, dto)).resolves.toEqual(createdInvite);
    expect(emailQueue.enqueueBestEffort).not.toHaveBeenCalled();
  });

  it('refuses a body device that differs from the path device before any lookup', async () => {
    await expect(service.createReservationInviteAsASupplyCustomer('device-2', dto)).rejects.toThrow(
      new BadRequestException('Device in the request body must match the device in the path'),
    );
    expect(InventoryRecord.findAvailableForInviteById).not.toHaveBeenCalled();
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
  });

  it('rejects Interruptible invite creates with the Reserved Rolling message', async () => {
    await expect(
      service.createReservationInviteAsASupplyCustomer(DEVICE_ID, {
        ...dto,
        contractType: ContractType.INTERRUPTIBLE,
        interruptibleNoticePeriod: 300_000,
      }),
    ).rejects.toMatchObject({
      response: {
        message: "This device isn't available for Interruptible contract type, please use Reserved Rolling",
      },
    });
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
  });

  it('rejects On Demand invite creates with the Reserved Rolling message', async () => {
    await expect(
      service.createReservationInviteAsASupplyCustomer(DEVICE_ID, {
        ...dto,
        contractType: ContractType.ON_DEMAND,
      }),
    ).rejects.toMatchObject({
      response: {
        message: "This device isn't available for On Demand contract type, please use Reserved Rolling",
      },
    });
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
  });

  it('rejects a notice period even when contractType is Reserved Rolling', async () => {
    await expect(
      service.createReservationInviteAsASupplyCustomer(DEVICE_ID, {
        ...dto,
        contractType: ContractType.RESERVED_ROLLING,
        interruptibleNoticePeriod: 300_000,
      }),
    ).rejects.toMatchObject({
      response: {
        message: expect.stringContaining('omit interruptibleNoticePeriod'),
      },
    });
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
  });

  it('accepts Reserved Rolling invite creates', async () => {
    await expect(
      service.createReservationInviteAsASupplyCustomer(DEVICE_ID, {
        ...dto,
        contractType: ContractType.RESERVED_ROLLING,
      }),
    ).resolves.toEqual(createdInvite);
  });

  it('refuses a second invite on a server that already has an active one with a conflict', async () => {
    vi.spyOn(InventoryRecord, 'findAvailableForInviteById').mockResolvedValue(null);
    vi.spyOn(ReservationInviteRecord, 'findActiveByDeviceForSupplierAggregates').mockResolvedValue([
      { id: 'invite-0' },
    ] as never);

    await expect(service.createReservationInviteAsASupplyCustomer(DEVICE_ID, dto)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(ReservationInviteRecord.findActiveByDeviceForSupplierAggregates).toHaveBeenCalledWith(
      DEVICE_ID,
      SUPPLIER_ORG,
    );
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
  });

  it('still reports a server that is not available for invites as not found', async () => {
    vi.spyOn(InventoryRecord, 'findAvailableForInviteById').mockResolvedValue(null);
    vi.spyOn(ReservationInviteRecord, 'findActiveByDeviceForSupplierAggregates').mockResolvedValue([]);

    await expect(service.createReservationInviteAsASupplyCustomer(DEVICE_ID, dto)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('does not create the invite when the supplier is not billing-onboarded', async () => {
    gateBus.runGate.mockRejectedValue(
      new LifecycleGateRejection('Complete billing onboarding before creating reservation invites'),
    );

    await expect(service.createReservationInviteAsASupplyCustomer(DEVICE_ID, dto)).rejects.toBeInstanceOf(
      LifecycleGateRejection,
    );
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
    expect(emailQueue.enqueueBestEffort).not.toHaveBeenCalled();
  });

  it('propagates GateUnavailableError when the circuit breaker is open', async () => {
    gateBus.runGate.mockRejectedValue(new GateUnavailableError('reservation.invite.authorize', 'commerce'));

    await expect(service.createReservationInviteAsASupplyCustomer(DEVICE_ID, dto)).rejects.toBeInstanceOf(
      GateUnavailableError,
    );
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
    expect(emailQueue.enqueueBestEffort).not.toHaveBeenCalled();
  });

  it('does not run the billing gate when the devices are not the supplier', async () => {
    vi.mocked(ReservationInviteRecord.findDevicesByIds).mockResolvedValue([{ id: DEVICE_ID, supplierId: 'other-org' }]);

    await expect(service.createReservationInviteAsASupplyCustomer(DEVICE_ID, dto)).rejects.toThrow(
      'Devices do not belong to supply organization',
    );
    expect(gateBus.runGate).not.toHaveBeenCalled();
    expect(ReservationInviteRecord.createInviteWithDeviceLinks).not.toHaveBeenCalled();
  });
});

describe('ReservationInvitesService.editReservationInviteAsASupplyCustomer', () => {
  const contextService = {
    requirePermission: vi.fn(),
    email: dto.inviterEmail,
    organizationId: SUPPLIER_ORG,
    requireIdentity: { organizationId: SUPPLIER_ORG },
  };
  const emailQueue = { enqueueBestEffort: vi.fn().mockResolvedValue(undefined) };
  const gateBus = { runGate: vi.fn().mockResolvedValue(undefined) };

  let service: ReservationInvitesService;

  const activeAggregate = {
    id: 'invite-1',
    organizationId: SUPPLIER_ORG,
    inviteeEmail: dto.inviteeEmail,
    inviteeOrganizationId: null,
    inviterEmail: dto.inviterEmail,
    dateExpires: dto.dateExpires,
    dateAccepted: null,
    dateDeleted: null,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(ReservationInviteRecord, 'findAggregateByIdUnscoped').mockResolvedValue(activeAggregate as never);
    vi.spyOn(ReservationInvitePresenter, 'isActive').mockReturnValue(true);
    vi.spyOn(ReservationInviteRecord, 'findDevicesByIds').mockResolvedValue([
      { id: DEVICE_ID, supplierId: SUPPLIER_ORG },
    ]);
    vi.spyOn(ReservationInviteRecord, 'applyEditWithDeviceLinks').mockResolvedValue(activeAggregate as never);
    vi.spyOn(ReservationInvitePresenter, 'toFullResponse').mockReturnValue(createdInvite);

    const moduleRef = await Test.createTestingModule({
      providers: [
        ReservationInvitesService,
        { provide: ContextService, useValue: contextService },
        { provide: EmailQueueService, useValue: emailQueue },
        { provide: HostPluginGateBus, useValue: gateBus },
      ],
    }).compile();
    service = moduleRef.get(ReservationInvitesService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const editDto = {
    deviceIds: [DEVICE_ID],
    price: 200,
    billingFrequency: BillingFrequency.WEEKLY,
    dateExpires: new Date('2027-06-01T00:00:00Z'),
  };

  it('accepts Reserved Rolling invite edits', async () => {
    await expect(
      service.editReservationInviteAsASupplyCustomer('invite-1', {
        ...editDto,
        contractType: ContractType.RESERVED_ROLLING,
      }),
    ).resolves.toEqual(createdInvite);
    expect(ReservationInviteRecord.applyEditWithDeviceLinks).toHaveBeenCalled();
  });

  it('rejects On Demand invite edits with the Reserved Rolling message', async () => {
    await expect(
      service.editReservationInviteAsASupplyCustomer('invite-1', {
        ...editDto,
        contractType: ContractType.ON_DEMAND,
      }),
    ).rejects.toMatchObject({
      response: {
        message: "This device isn't available for On Demand contract type, please use Reserved Rolling",
      },
    });
    expect(ReservationInviteRecord.applyEditWithDeviceLinks).not.toHaveBeenCalled();
  });

  it('rejects Interruptible invite edits with the Reserved Rolling message', async () => {
    await expect(
      service.editReservationInviteAsASupplyCustomer('invite-1', {
        ...editDto,
        contractType: ContractType.INTERRUPTIBLE,
        interruptibleNoticePeriod: 300_000,
      }),
    ).rejects.toMatchObject({
      response: {
        message: "This device isn't available for Interruptible contract type, please use Reserved Rolling",
      },
    });
    expect(ReservationInviteRecord.applyEditWithDeviceLinks).not.toHaveBeenCalled();
  });

  it('rejects a notice period even when contractType is Reserved Rolling', async () => {
    await expect(
      service.editReservationInviteAsASupplyCustomer('invite-1', {
        ...editDto,
        contractType: ContractType.RESERVED_ROLLING,
        interruptibleNoticePeriod: 300_000,
      }),
    ).rejects.toMatchObject({
      response: {
        message: expect.stringContaining('omit interruptibleNoticePeriod'),
      },
    });
    expect(ReservationInviteRecord.applyEditWithDeviceLinks).not.toHaveBeenCalled();
  });
});

describe('ReservationInvitesService scope-before-active ordering', () => {
  const callerOrgId = 'caller-org';
  const callerEmail = 'caller@example.com';
  const otherOrgId = 'other-org';

  let service: ReservationInvitesService;

  const baseRow = {
    id: 'invite-1',
    inviteeEmail: 'someone-else@example.com',
    inviterEmail: 'sales@other.example.com',
    inviteeOrganizationId: null,
    price: 100,
    billingFrequency: BillingFrequency.MONTHLY,
    manualBilling: false,
    interruptibleNoticePeriod: null,
    notes: null,
    dateAccepted: null,
    dateCreated: new Date('2026-01-01'),
    dateDeleted: null,
    dateExpires: new Date('2099-01-01'),
    dateUpdated: null,
    organizationId: otherOrgId,
    reservationId: null,
  };

  const inactive = { dateDeleted: new Date('2025-04-18'), dateExpires: new Date('2025-04-20') };

  function aggregate(overrides: Partial<typeof baseRow> = {}): ReservationInviteAggregate {
    return { ...baseRow, ...overrides, serversInReservationInvite: [], inviteeOrganization: null };
  }

  beforeEach(async () => {
    const contextService = {
      requirePermission: vi.fn(),
      get requireIdentity() {
        return { organizationId: callerOrgId };
      },
      get organizationId() {
        return callerOrgId;
      },
      get email() {
        return callerEmail;
      },
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        ReservationInvitesService,
        { provide: ContextService, useValue: contextService },
        { provide: EmailQueueService, useValue: {} },
        { provide: HostPluginGateBus, useValue: {} },
      ],
    }).compile();
    service = moduleRef.get(ReservationInvitesService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('fetchReservationInviteForUser', () => {
    it('returns 404 for an inactive invite the caller is not the invitee of', async () => {
      vi.spyOn(ReservationInviteRecord, 'findAggregateByIdUnscoped').mockResolvedValue(aggregate(inactive));
      await expect(service.fetchReservationInviteForUser('invite-1')).rejects.toThrow(NotFoundException);
    });

    it('returns 400 for an inactive invite addressed to the caller', async () => {
      vi.spyOn(ReservationInviteRecord, 'findAggregateByIdUnscoped').mockResolvedValue(
        aggregate({ ...inactive, inviteeEmail: callerEmail }),
      );
      await expect(service.fetchReservationInviteForUser('invite-1')).rejects.toThrow(BadRequestException);
    });

    it('returns 404 for a missing invite', async () => {
      vi.spyOn(ReservationInviteRecord, 'findAggregateByIdUnscoped').mockResolvedValue(null);
      await expect(service.fetchReservationInviteForUser('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('acceptReservationInvite', () => {
    it('returns 404 for an inactive invite the caller is not the invitee of', async () => {
      vi.spyOn(ReservationInviteRecord, 'findByIdOrThrowUnscoped').mockResolvedValue(
        ReservationInviteRecord.fromRow({ ...baseRow, ...inactive }) as never,
      );
      await expect(service.acceptReservationInvite('invite-1')).rejects.toThrow(NotFoundException);
    });

    it('returns 400 for an inactive invite addressed to the caller org', async () => {
      vi.spyOn(ReservationInviteRecord, 'findByIdOrThrowUnscoped').mockResolvedValue(
        ReservationInviteRecord.fromRow({ ...baseRow, ...inactive, inviteeOrganizationId: callerOrgId }) as never,
      );
      await expect(service.acceptReservationInvite('invite-1')).rejects.toThrow(ReservationInviteNotActiveException);
    });

    it('accepts an active invite addressed to the caller', async () => {
      const record = ReservationInviteRecord.fromRow({ ...baseRow, inviteeEmail: callerEmail });
      vi.spyOn(ReservationInviteRecord, 'findByIdOrThrowUnscoped').mockResolvedValue(record as never);
      const save = vi.spyOn(record, 'save').mockResolvedValue(record);
      await service.acceptReservationInvite('invite-1');
      expect(save).toHaveBeenCalled();
      expect(record.data.dateAccepted).toBeInstanceOf(Date);
    });
  });

  describe('supplier edit/delete', () => {
    const editDto = {
      deviceIds: [DEVICE_ID],
      price: 200,
      billingFrequency: BillingFrequency.WEEKLY,
      dateExpires: new Date('2099-01-01'),
      contractType: ContractType.RESERVED_ROLLING,
    } as unknown as Parameters<typeof ReservationInvitesService.prototype.editReservationInviteAsASupplyCustomer>[1];

    it('edit returns 404 for another org inactive invite', async () => {
      vi.spyOn(ReservationInviteRecord, 'findAggregateByIdUnscoped').mockResolvedValue(aggregate(inactive));
      const edit = vi.spyOn(ReservationInviteRecord, 'applyEditWithDeviceLinks');
      await expect(service.editReservationInviteAsASupplyCustomer('invite-1', editDto)).rejects.toThrow(
        NotFoundException,
      );
      expect(edit).not.toHaveBeenCalled();
    });

    it('delete returns 404 for another org inactive invite', async () => {
      vi.spyOn(ReservationInviteRecord, 'findAggregateByIdUnscoped').mockResolvedValue(aggregate(inactive));
      const softDelete = vi.spyOn(ReservationInviteRecord, 'softDeleteIfActiveUnscoped');
      await expect(service.deleteReservationInviteAsASupplyCustomer('invite-1')).rejects.toThrow(NotFoundException);
      expect(softDelete).not.toHaveBeenCalled();
    });

    it('delete returns 400 for the caller org own inactive invite', async () => {
      vi.spyOn(ReservationInviteRecord, 'findAggregateByIdUnscoped').mockResolvedValue(
        aggregate({ ...inactive, organizationId: callerOrgId }),
      );
      const softDelete = vi.spyOn(ReservationInviteRecord, 'softDeleteIfActiveUnscoped');
      await expect(service.deleteReservationInviteAsASupplyCustomer('invite-1')).rejects.toThrow(BadRequestException);
      expect(softDelete).not.toHaveBeenCalled();
    });
  });
});
