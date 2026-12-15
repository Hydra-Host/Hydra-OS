import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { CreateReservationInviteRequest, EditReservationInviteRequest } from '@repo/api-client';
import { paginateArray, type PaginationQuery } from '@repo/database/pagination';
import { interruptibleNoticePeriodRejectionMessage, inviteContractTypeWriteRejection } from '@repo/utils';
import { ContextService } from 'src/common/context/context.service';
import { EmailQueueService } from 'src/email/email-queue.service';
import { InventoryRecord } from 'src/inventory/inventory.record';
import { HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { ReservationInvitePresenter } from './reservation-invite.presenter';
import {
  ACTIVE_INVITE_MESSAGE,
  ReservationInviteAggregate,
  ReservationInviteRecord,
} from './reservation-invite.record';

type InviteeScope = {
  inviteeEmail: string | null;
  inviteeOrganizationId: string | null;
};

@Injectable()
export class ReservationInvitesService {
  constructor(
    private readonly contextService: ContextService,
    private readonly emailQueue: EmailQueueService,
    private readonly gateBus: HostPluginGateBus,
  ) {}

  async createReservationInviteAsASupplyCustomer(deviceId: string, dto: CreateReservationInviteRequest) {
    this.contextService.requirePermission('reservation-invite', 'create');
    if (dto.inviterEmail !== this.contextService.email) {
      throw new BadRequestException('Inviter must be the same as the current user');
    }
    if (dto.deviceIds[0] !== deviceId) {
      throw new BadRequestException('Device in the request body must match the device in the path');
    }
    await this.assertDeviceAvailableForInvite(deviceId);

    const contractTypeRejection = inviteContractTypeWriteRejection({
      contractType: dto.contractType,
      interruptibleNoticePeriod: dto.interruptibleNoticePeriod,
    });
    if (contractTypeRejection) {
      throw new BadRequestException(contractTypeRejection);
    }
    if (dto.interruptibleNoticePeriod != null) {
      throw new BadRequestException(interruptibleNoticePeriodRejectionMessage());
    }

    await this.checkDevicesBelongToSupplyOrganization({ deviceIds: dto.deviceIds });

    await this.gateBus.runGate('reservation.invite.authorize', {
      supplierOrganizationId: this.contextService.organizationId,
    });

    const sanitisedDto: CreateReservationInviteRequest = {
      ...dto,
      organizationId: this.contextService.organizationId,
      interruptibleNoticePeriod: null,
    };

    const aggregate = await ReservationInviteRecord.createInviteWithDeviceLinks(sanitisedDto);

    if (aggregate.inviteeEmail) {
      await this.emailQueue.enqueueBestEffort(
        {
          kind: 'reservationInvite',
          from: aggregate.inviterEmail,
          emails: [aggregate.inviteeEmail],
          reservationEndDate: aggregate.dateExpires.toLocaleDateString(),
        },
        { jobId: `reservation-invite-${aggregate.id}` },
      );
    }

    return ReservationInvitePresenter.toFullResponse(aggregate);
  }

  async fetchAllReservationInvitesByDeviceIdForSupplier(deviceId: string, query: PaginationQuery) {
    // Scope is device.supplierId, not invite.organizationId — suppliers must also see admin-issued invites.
    const supplierId = this.contextService.organizationId;
    const aggregates = await ReservationInviteRecord.findActiveByDeviceForSupplierAggregates(deviceId, supplierId);
    const responses = aggregates.map((aggregate) => ReservationInvitePresenter.toDeviceListingResponse(aggregate));
    return paginateArray(responses, query, { searchableFields: [] });
  }

  async editReservationInviteAsASupplyCustomer(id: string, dto: EditReservationInviteRequest) {
    this.contextService.requirePermission('reservation-invite', 'update');
    const aggregate = await this.restoreAggregate(id);
    this.checkInviterBelongsToSupplyOrganization(aggregate);
    this.assertActive(aggregate);
    await this.checkDevicesBelongToSupplyOrganization({ deviceIds: dto.deviceIds });

    const contractTypeRejection = inviteContractTypeWriteRejection({
      contractType: dto.contractType,
      interruptibleNoticePeriod: dto.interruptibleNoticePeriod,
    });
    if (contractTypeRejection) {
      throw new BadRequestException(contractTypeRejection);
    }
    if (dto.interruptibleNoticePeriod != null) {
      throw new BadRequestException(interruptibleNoticePeriodRejectionMessage());
    }

    const updated = await ReservationInviteRecord.applyEditWithDeviceLinks(id, {
      ...dto,
      interruptibleNoticePeriod: null,
    });
    return ReservationInvitePresenter.toFullResponse(updated);
  }

  async deleteReservationInviteAsASupplyCustomer(id: string): Promise<void> {
    this.contextService.requirePermission('reservation-invite', 'delete');
    const aggregate = await this.restoreAggregate(id);
    this.checkInviterBelongsToSupplyOrganization(aggregate);
    this.assertActive(aggregate);
    const deleted = await ReservationInviteRecord.softDeleteIfActiveUnscoped(id);
    if (!deleted) {
      throw new BadRequestException('Reservation invite is not active');
    }
  }

  async acceptReservationInvite(id: string): Promise<void> {
    const record = await ReservationInviteRecord.findByIdOrThrowUnscoped(id);
    this.checkInviteeBelongsToOrganization({
      inviteeEmail: record.data.inviteeEmail,
      inviteeOrganizationId: record.data.inviteeOrganizationId,
    });
    record.accept();
    await record.save();
  }

  async fetchReservationInviteForUser(id: string) {
    const aggregate = await this.restoreAggregate(id);
    this.checkInviteeBelongsToOrganization({
      inviteeEmail: aggregate.inviteeEmail,
      inviteeOrganizationId: aggregate.inviteeOrganizationId,
    });
    this.assertActive(aggregate);
    return ReservationInvitePresenter.toUserResponse(aggregate);
  }

  async fetchAllReservationInvitesForUser(query: PaginationQuery) {
    const identity = this.contextService.requireIdentity;
    const email = this.contextService.email;

    const aggregates = await ReservationInviteRecord.findActiveForInviteeAggregates(email, [identity.organizationId]);

    const responses = aggregates
      .map((aggregate) => ReservationInvitePresenter.toUserListResponse(aggregate))
      .filter((invite) => invite.isActive);
    return paginateArray(responses, query, { searchableFields: [] });
  }

  // Existence 404 only — each caller scope-checks before its own assertActive call.
  private async restoreAggregate(id: string): Promise<ReservationInviteAggregate> {
    const aggregate = await ReservationInviteRecord.findAggregateByIdUnscoped(id);
    if (!aggregate) {
      throw new NotFoundException('Reservation invite not found');
    }
    return aggregate;
  }

  private assertActive(aggregate: ReservationInviteAggregate) {
    if (!ReservationInvitePresenter.isActive(aggregate)) {
      throw new BadRequestException('Reservation invite is not active');
    }
  }

  private async assertDeviceAvailableForInvite(deviceId: string) {
    const aggregate = await InventoryRecord.findAvailableForInviteById(deviceId);
    if (!aggregate) {
      const supplierId = this.contextService.organizationId;
      const invites = await ReservationInviteRecord.findActiveByDeviceForSupplierAggregates(deviceId, supplierId);
      if (invites.length > 0) {
        throw new ConflictException(ACTIVE_INVITE_MESSAGE);
      }
      throw new NotFoundException('Listing not found');
    }
    return aggregate;
  }

  private checkInviterBelongsToSupplyOrganization(aggregate: ReservationInviteAggregate) {
    const organizationId = this.contextService.organizationId;
    if (aggregate.organizationId !== organizationId) {
      throw new NotFoundException('Reservation invite not found');
    }
  }

  private async checkDevicesBelongToSupplyOrganization(dto: { deviceIds: string[] }) {
    const identity = this.contextService.requireIdentity;
    const devices = await ReservationInviteRecord.findDevicesByIds(dto.deviceIds);
    if (devices.some((device) => device.supplierId !== identity.organizationId)) {
      throw new BadRequestException('Devices do not belong to supply organization');
    }
  }

  private checkInviteeBelongsToOrganization(scope: InviteeScope) {
    const identity = this.contextService.requireIdentity;
    const email = this.contextService.email;
    const isEmailMatch = scope.inviteeEmail === email;
    const isOrganizationMatch = scope.inviteeOrganizationId && identity.organizationId === scope.inviteeOrganizationId;
    if (!isEmailMatch && !isOrganizationMatch) {
      throw new NotFoundException('Reservation invite not found');
    }
  }
}
