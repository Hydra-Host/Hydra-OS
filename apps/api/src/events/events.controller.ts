import { Controller, Sse } from '@nestjs/common';
import { NOTIFICATION_EVENTS_PATH, NOTIFICATION_SSE_EVENT_TYPE, type NotificationSseEvent } from '@repo/api-client';
import { EMPTY, Observable, filter, map, takeUntil } from 'rxjs';
import { isSessionIdentity } from 'src/auth/identity-context';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { resolveDeviceEventViewer } from './device-event-viewer';
import { eventVisibleTo, toWire } from './events.types';
import { RedisPubSubService } from './redis-pubsub.service';
import { StreamCredentialCheck } from './stream-credential-check';

interface SseMessage {
  data: string;
}

@Controller()
export class EventsController {
  constructor(
    private readonly redisPubSub: RedisPubSubService,
    private readonly contextService: ContextService,
    private readonly streamCheck: StreamCredentialCheck,
    @Logger(EventsController.name) private readonly logger: LoggerService,
  ) {}

  @Sse('api/events/devices')
  streamDeviceEvents(): Observable<SseMessage> {
    const viewer = resolveDeviceEventViewer(this.contextService);
    const userId = this.contextService.identity ? this.contextService.userId : null;
    this.logger.log(
      `[SSE] Client connected to event stream (org: ${viewer.organizationId ?? 'unscoped'}, user: ${userId ?? 'unknown'})`,
    );

    return this.redisPubSub.deviceEvents$.pipe(
      filter((event) => eventVisibleTo(event, viewer)),
      map((event) => ({ data: JSON.stringify(toWire(event)) })),
      takeUntil(this.streamCheck.watch(viewer)),
    );
  }

  @Sse(NOTIFICATION_EVENTS_PATH.slice(1))
  streamNotificationPings(): Observable<SseMessage> {
    // An API key gets an empty stream. The inbox routes use the same session check and throw.
    if (!isSessionIdentity(this.contextService.identity)) return EMPTY;
    const userId = this.contextService.userId;
    if (!userId) return EMPTY;
    return this.redisPubSub.notificationPings$.pipe(
      filter((ping) => ping.userId === userId),
      map((ping) => {
        const frame = {
          type: NOTIFICATION_SSE_EVENT_TYPE,
          ...(ping.alert ? { alert: ping.alert } : {}),
        } satisfies NotificationSseEvent;
        return { data: JSON.stringify(frame) };
      }),
    );
  }
}
