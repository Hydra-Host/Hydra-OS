import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { DeliveryStatus, WebhookEventType } from '@repo/database';
import { createHmac } from 'node:crypto';
import { createLoggerMock, createLoggerProvidersForTest } from 'src/common/logger-test-utils';
import { Mock, vi } from 'vitest';
import {
  mockFailedWebhookDelivery,
  mockInactiveWebhook,
  mockPendingWebhookDelivery,
  mockRetryingWebhookDelivery,
  mockWebhook,
  mockWebhookDelivery,
} from '../../prisma/fixtures';
import { WebhookDeliveryRepository } from '../webhook-delivery.repository';
import { WebhookDeliveryService } from '../webhook-delivery.service';
import { postWebhook, type WebhookPostResponse } from '../webhook-post';
import { WebhookRepository } from '../webhook.repository';
import { WebhookService } from '../webhook.service';
import { PinnedIpHttpsAgent, WebhookConfig, WebhookEventDTO, assertSafeDeliveryUrl } from '../webhook.types';

vi.mock('../webhook-post');

vi.mock('../webhook.types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../webhook.types')>();
  return {
    ...actual,
    assertSafeDeliveryUrl: vi.fn(),
  };
});

describe('WebhookDeliveryService', () => {
  let service: WebhookDeliveryService;
  let logger: ReturnType<typeof createLoggerMock>;
  let mockWebhookService: {
    resetFailureCount: Mock;
    incrementFailureCount: Mock;
  };
  let mockDeliveryRepo: {
    create: Mock;
    findById: Mock;
    incrementAttempts: Mock;
    updateToSuccess: Mock;
    updateToFailed: Mock;
    update: Mock;
    createImmediateRetry: Mock;
    getDeliveryDetails: Mock;
    cleanupOldDeliveries: Mock;
    releaseExpiredLocks: Mock;
    findManyForOrganization: Mock;
  };
  let mockWebhookRepo: {
    findById: Mock;
    reactivateWebhook: Mock;
    isOrganizationSuspended: Mock;
  };

  const mockEvent: WebhookEventDTO = {
    eventType: WebhookEventType.DEVICE_LISTING_CREATED,
    data: { listingId: 'listing-123' },
    timestamp: new Date(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    vi.mocked(assertSafeDeliveryUrl).mockResolvedValue({ address: '93.184.216.34', family: 4 });

    vi.mocked(postWebhook).mockReset();
    mockWebhookService = {
      resetFailureCount: vi.fn(),
      incrementFailureCount: vi.fn(),
    };
    mockDeliveryRepo = {
      create: vi.fn(),
      findById: vi.fn(),
      incrementAttempts: vi.fn(),
      updateToSuccess: vi.fn(),
      updateToFailed: vi.fn(),
      update: vi.fn(),
      createImmediateRetry: vi.fn(),
      getDeliveryDetails: vi.fn(),
      cleanupOldDeliveries: vi.fn(),
      releaseExpiredLocks: vi.fn(),
      findManyForOrganization: vi.fn(),
    };
    mockWebhookRepo = {
      findById: vi.fn(),
      reactivateWebhook: vi.fn(),
      isOrganizationSuspended: vi.fn().mockResolvedValue(false),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookDeliveryService,
        {
          provide: WebhookService,
          useValue: mockWebhookService,
        },
        {
          provide: WebhookDeliveryRepository,
          useValue: mockDeliveryRepo,
        },
        {
          provide: WebhookRepository,
          useValue: mockWebhookRepo,
        },
        {
          provide: ConfigService,
          useValue: { get: vi.fn() },
        },
        ...createLoggerProvidersForTest(),
      ],
    }).compile();

    service = module.get<WebhookDeliveryService>(WebhookDeliveryService);
    logger = module.get('LoggerServiceWebhookDeliveryService');
  });

  describe('scheduleDelivery', () => {
    it('should create a delivery and schedule immediate attempt', async () => {
      mockDeliveryRepo.create.mockResolvedValue(mockPendingWebhookDelivery);
      vi.spyOn(global, 'setImmediate');

      const result = await service.scheduleDelivery(mockWebhook, mockEvent);

      expect(result).toEqual(mockPendingWebhookDelivery);
      expect(mockDeliveryRepo.create).toHaveBeenCalledWith(mockWebhook.id, mockEvent.eventType, {
        eventType: mockEvent.eventType,
        data: mockEvent.data,
        timestamp: mockEvent.timestamp,
      });
      expect(setImmediate).toHaveBeenCalled();
    });
  });

  describe('attemptDelivery', () => {
    it('should successfully deliver webhook', async () => {
      const successResponse: WebhookPostResponse = { data: { success: true }, status: 200, statusText: 'OK' };

      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);
      mockDeliveryRepo.updateToSuccess.mockResolvedValue(successResponse);
      vi.mocked(postWebhook).mockResolvedValue(successResponse);

      await service.attemptDelivery('delivery-123');

      expect(mockDeliveryRepo.incrementAttempts).toHaveBeenCalledWith('delivery-123');
      expect(postWebhook).toHaveBeenCalledWith(mockWebhook.endpoint, {
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'X-Webhook-Signature': expect.any(String),
          'X-Webhook-Event': WebhookEventType.DEVICE_LISTING_CREATED,
          'X-Webhook-Delivery': mockPendingWebhookDelivery.id,
        }),
        body: JSON.stringify(mockPendingWebhookDelivery.payload),
        timeoutMs: WebhookConfig.TIMEOUT,
        maxResponseBytes: WebhookConfig.MAX_PAYLOAD_BYTES,
        httpsAgent: expect.any(PinnedIpHttpsAgent),
      });
      expect(mockDeliveryRepo.updateToSuccess).toHaveBeenCalledWith('delivery-123', successResponse);
      expect(mockWebhookService.resetFailureCount).toHaveBeenCalledWith(mockWebhook.id);
    });

    it('signs the payload the way the create dialog tells customers to verify it', async () => {
      const successResponse: WebhookPostResponse = { data: { success: true }, status: 200, statusText: 'OK' };
      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);
      vi.mocked(postWebhook).mockResolvedValue(successResponse);

      await service.attemptDelivery('delivery-123');

      const [, request] = vi.mocked(postWebhook).mock.calls[0];
      const expected = createHmac('sha256', mockWebhook.secret)
        .update(JSON.stringify(mockPendingWebhookDelivery.payload), 'utf8')
        .digest('hex');
      expect(request.headers).toMatchObject({ 'X-Webhook-Signature': `sha256=${expected}` });
      expect(request.body).toBe(JSON.stringify(mockPendingWebhookDelivery.payload));
    });

    it('records the delivery without a request in sandbox mode', async () => {
      vi.stubEnv('BROKKR_SANDBOX', 'true');
      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);

      await service.attemptDelivery('delivery-123');

      vi.unstubAllEnvs();
      expect(postWebhook).not.toHaveBeenCalled();
      expect(mockDeliveryRepo.updateToSuccess).toHaveBeenCalledWith(
        'delivery-123',
        expect.objectContaining({ status: 202 }),
      );
      expect(mockWebhookService.resetFailureCount).toHaveBeenCalledWith(mockWebhook.id);
    });

    it('records the delivery in sandbox mode even when the endpoint fails the SSRF guard', async () => {
      vi.stubEnv('BROKKR_SANDBOX', 'true');
      vi.mocked(assertSafeDeliveryUrl).mockRejectedValue(new BadRequestException('private address'));
      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);

      await service.attemptDelivery('delivery-123');

      vi.unstubAllEnvs();
      expect(postWebhook).not.toHaveBeenCalled();
      expect(mockDeliveryRepo.updateToSuccess).toHaveBeenCalledWith(
        'delivery-123',
        expect.objectContaining({ status: 202 }),
      );
    });

    it('should handle HTTP error response', async () => {
      const errorResponse: WebhookPostResponse = {
        data: { error: 'Bad Request' },
        status: 400,
        statusText: 'Bad Request',
      };

      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);
      vi.mocked(postWebhook).mockResolvedValue(errorResponse);
      mockDeliveryRepo.update.mockResolvedValue(mockFailedWebhookDelivery);

      await service.attemptDelivery('delivery-123');

      expect(mockDeliveryRepo.update).toHaveBeenCalledWith(
        'delivery-123',
        expect.objectContaining({
          status: DeliveryStatus.RETRYING,
          errorMessage: expect.stringContaining('HTTP 400'),
          httpStatus: 400,
          nextRetryAt: expect.any(Date),
        }),
      );
    });

    it('should handle network error', async () => {
      const networkError = new Error('Network error');

      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);
      vi.mocked(postWebhook).mockRejectedValue(networkError);
      mockDeliveryRepo.update.mockResolvedValue(mockFailedWebhookDelivery);

      await service.attemptDelivery('delivery-123');

      expect(mockDeliveryRepo.update).toHaveBeenCalledWith(
        'delivery-123',
        expect.objectContaining({
          status: DeliveryStatus.RETRYING,
          errorMessage: 'Network error',
        }),
      );
    });

    it('should capitalize timeout in error messages', async () => {
      const timeoutError = new Error('timeout of 10000ms exceeded');

      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);
      vi.mocked(postWebhook).mockRejectedValue(timeoutError);
      mockDeliveryRepo.update.mockResolvedValue(mockFailedWebhookDelivery);

      await service.attemptDelivery('delivery-123');

      expect(mockDeliveryRepo.update).toHaveBeenCalledWith(
        'delivery-123',
        expect.objectContaining({
          status: DeliveryStatus.RETRYING,
          errorMessage: 'Timeout of 10000ms exceeded',
        }),
      );
    });

    it('should reject delivery when payload exceeds the size limit', async () => {
      const oversizedPayload = { blob: 'x'.repeat(WebhookConfig.MAX_PAYLOAD_BYTES + 1) };
      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        payload: oversizedPayload,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);

      await service.attemptDelivery('delivery-123');

      expect(postWebhook).not.toHaveBeenCalled();
      expect(mockDeliveryRepo.updateToFailed).toHaveBeenCalledWith(
        'delivery-123',
        expect.stringContaining('exceeds limit'),
      );
    });

    it('should skip delivery for inactive webhook', async () => {
      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockInactiveWebhook,
      });

      await service.attemptDelivery('delivery-123');

      expect(mockDeliveryRepo.updateToFailed).toHaveBeenCalledWith('delivery-123', 'Webhook is inactive');
      expect(postWebhook).not.toHaveBeenCalled();
    });

    it('fails the delivery of a suspended organization with no request', async () => {
      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockWebhookRepo.isOrganizationSuspended.mockResolvedValue(true);

      await service.attemptDelivery('delivery-123');

      expect(mockWebhookRepo.isOrganizationSuspended).toHaveBeenCalledWith(mockWebhook.organizationId);
      expect(mockDeliveryRepo.updateToFailed).toHaveBeenCalledWith('delivery-123', 'Organization is suspended');
      expect(postWebhook).not.toHaveBeenCalled();
      expect(mockDeliveryRepo.incrementAttempts).not.toHaveBeenCalled();
      expect(mockWebhookService.incrementFailureCount).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`organization ${mockWebhook.organizationId} is suspended`),
      );
    });

    it('fails a delivery to a host name of the hub as a blocked target', async () => {
      vi.stubEnv('BASE_URL', 'https://example.com');
      mockDeliveryRepo.findById.mockResolvedValue({
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      });
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);

      await service.attemptDelivery('delivery-123');

      vi.unstubAllEnvs();
      expect(postWebhook).not.toHaveBeenCalled();
      expect(assertSafeDeliveryUrl).not.toHaveBeenCalled();
      expect(mockWebhookService.incrementFailureCount).toHaveBeenCalled();
    });

    it('should mark as failed after max retries', async () => {
      const maxRetriesDelivery = {
        ...mockPendingWebhookDelivery,
        attempts: WebhookConfig.MAX_RETRIES,
        webhook: mockWebhook,
      };
      const networkError = new Error('Network error');

      mockDeliveryRepo.findById.mockResolvedValue(maxRetriesDelivery);
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);
      vi.mocked(postWebhook).mockRejectedValue(networkError);
      mockDeliveryRepo.update.mockResolvedValue(mockFailedWebhookDelivery);

      await service.attemptDelivery('delivery-123');

      expect(mockDeliveryRepo.update).toHaveBeenCalledWith(
        'delivery-123',
        expect.objectContaining({
          status: DeliveryStatus.FAILED,
          errorMessage: 'Network error',
        }),
      );
      expect(mockWebhookService.incrementFailureCount).toHaveBeenCalledWith(mockWebhook.id);
    });

    it('should handle DEPLOYMENT_INTERRUPTED event correctly', async () => {
      const deploymentInterruptedDelivery = {
        id: 'delivery-deployment-interrupted',
        webhookId: 'webhook-456',
        eventType: WebhookEventType.DEPLOYMENT_INTERRUPTED,
        payload: {
          eventType: WebhookEventType.DEPLOYMENT_INTERRUPTED,
          data: {
            id: 'deployment-123',
            nickname: 'Production Server',
            isInterruptible: true,
            scheduledInterruptionTime: new Date().toISOString(),
          },
          timestamp: new Date().toISOString(),
        } as any,
        status: DeliveryStatus.PENDING,
        attempts: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        webhook: {
          ...mockWebhook,
          events: [WebhookEventType.DEPLOYMENT_INTERRUPTED],
        },
        idempotencyKey: 'idempotency-key-123',
        httpStatus: null,
        responseBody: null,
        errorMessage: null,
        lastError: null,
        nextRetryAt: null,
        lockToken: null,
        lockExpiresAt: null,
        deliveredAt: null,
        processingLockedBy: null,
        processingLockedAt: null,
        processingLockExpires: null,
      };

      const successResponse: WebhookPostResponse = { data: { success: true }, status: 200, statusText: 'OK' };

      mockDeliveryRepo.findById.mockResolvedValue(deploymentInterruptedDelivery);
      mockDeliveryRepo.incrementAttempts.mockResolvedValue(1);
      mockDeliveryRepo.updateToSuccess.mockResolvedValue(successResponse);
      vi.mocked(postWebhook).mockResolvedValue(successResponse);

      await service.attemptDelivery('delivery-deployment-interrupted');

      expect(postWebhook).toHaveBeenCalledWith(
        mockWebhook.endpoint,
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Webhook-Event': WebhookEventType.DEPLOYMENT_INTERRUPTED,
            'X-Webhook-Delivery': 'delivery-deployment-interrupted',
          }),
        }),
      );

      const [, request] = vi.mocked(postWebhook).mock.calls[0];
      expect(JSON.parse(request.body)).toEqual({
        eventType: WebhookEventType.DEPLOYMENT_INTERRUPTED,
        data: expect.objectContaining({
          id: 'deployment-123',
          nickname: 'Production Server',
          isInterruptible: true,
        }),
        timestamp: expect.any(String),
      });
    });
  });

  describe('retryDelivery', () => {
    it('should retry a failed delivery as a new delivery record', async () => {
      const failedDelivery = {
        ...mockFailedWebhookDelivery,
        webhook: mockWebhook,
      };

      mockDeliveryRepo.findById.mockResolvedValue(failedDelivery);
      mockDeliveryRepo.createImmediateRetry.mockResolvedValue(mockWebhookDelivery);
      mockWebhookRepo.findById.mockResolvedValue(mockWebhook);
      const attempt = vi.spyOn(service, 'attemptDelivery').mockResolvedValue();

      const result = await service.retryDelivery(mockFailedWebhookDelivery.id);
      await new Promise((resolve) => setImmediate(resolve));

      expect(result).toEqual(mockWebhookDelivery);
      expect(mockDeliveryRepo.createImmediateRetry).toHaveBeenCalledWith(failedDelivery);
      expect(mockDeliveryRepo.update).not.toHaveBeenCalled();
      expect(attempt).toHaveBeenCalledWith(mockWebhookDelivery.id, mockWebhook);
    });

    it('should reactivate inactive webhook on retry', async () => {
      const failedDelivery = {
        ...mockFailedWebhookDelivery,
        webhook: mockInactiveWebhook,
      };

      mockDeliveryRepo.findById.mockResolvedValue(failedDelivery);
      mockWebhookRepo.reactivateWebhook.mockResolvedValue({
        ...mockInactiveWebhook,
        isActive: true,
        failureCount: 0,
        lastFailureAt: null,
      });
      mockDeliveryRepo.createImmediateRetry.mockResolvedValue(mockWebhookDelivery);
      mockWebhookRepo.findById.mockResolvedValue({
        ...mockInactiveWebhook,
        isActive: true,
      });

      await service.retryDelivery('delivery-123');

      expect(mockWebhookRepo.reactivateWebhook).toHaveBeenCalledWith(mockInactiveWebhook.id);
    });

    it('should throw NotFoundException for non-existent delivery', async () => {
      mockDeliveryRepo.findById.mockResolvedValue(null);

      await expect(service.retryDelivery('delivery-123')).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException for pending delivery', async () => {
      const pendingDelivery = {
        ...mockPendingWebhookDelivery,
        webhook: mockWebhook,
      };

      mockDeliveryRepo.findById.mockResolvedValue(pendingDelivery);

      await expect(service.retryDelivery('delivery-123')).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException for retrying delivery', async () => {
      const retryingDelivery = {
        ...mockRetryingWebhookDelivery,
        webhook: mockWebhook,
      };

      mockDeliveryRepo.findById.mockResolvedValue(retryingDelivery);

      await expect(service.retryDelivery('delivery-123')).rejects.toThrow(BadRequestException);
    });
  });

  describe('getDeliveryDetails', () => {
    it('should return delivery details', async () => {
      const deliveryWithWebhook = {
        ...mockWebhookDelivery,
        webhook: {
          endpoint: mockWebhook.endpoint,
          description: mockWebhook.description,
        },
      };

      mockDeliveryRepo.getDeliveryDetails.mockResolvedValue(deliveryWithWebhook);

      const result = await service.getDeliveryDetails('delivery-123', 'org-1');

      expect(result).toEqual(deliveryWithWebhook);
      expect(mockDeliveryRepo.getDeliveryDetails).toHaveBeenCalledWith('delivery-123', 'org-1');
    });

    it('should throw NotFoundException when delivery not found', async () => {
      mockDeliveryRepo.getDeliveryDetails.mockResolvedValue(null);

      await expect(service.getDeliveryDetails('delivery-123', 'org-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('cleanupOldDeliveries', () => {
    it('should clean up old deliveries and release expired locks', async () => {
      mockDeliveryRepo.cleanupOldDeliveries.mockResolvedValue({ count: 100 });
      mockDeliveryRepo.releaseExpiredLocks.mockResolvedValue({ count: 5 });

      const result = await service.cleanupOldDeliveries(30);

      expect(result).toBe(100);
      expect(mockDeliveryRepo.cleanupOldDeliveries).toHaveBeenCalledWith(30);
      expect(mockDeliveryRepo.releaseExpiredLocks).toHaveBeenCalled();
    });
  });

  describe('getDeliveries', () => {
    it('should return deliveries for organization', async () => {
      const deliveriesWithWebhook = [
        {
          ...mockWebhookDelivery,
          webhook: {
            endpoint: mockWebhook.endpoint,
            description: mockWebhook.description,
          },
        },
      ];
      mockDeliveryRepo.findManyForOrganization.mockResolvedValue(deliveriesWithWebhook);

      const result = await service.getDeliveries('org-123');

      expect(result).toEqual(deliveriesWithWebhook);
      expect(mockDeliveryRepo.findManyForOrganization).toHaveBeenCalledWith('org-123');
    });
  });
});
