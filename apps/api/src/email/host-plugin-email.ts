import type { EmailMessage, PluginEmail } from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';

import { EmailQueueService } from './email-queue.service';

@Injectable()
export class HostPluginEmail implements PluginEmail {
  constructor(private readonly emailQueue: EmailQueueService) {}

  send(message: EmailMessage): Promise<void> {
    return this.emailQueue.enqueue({ kind: 'raw', message });
  }
}
