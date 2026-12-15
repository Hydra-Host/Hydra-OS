import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { WebhookDeliveryRepository } from './webhook-delivery.repository';
import { WebhookDeliveryService } from './webhook-delivery.service';
import { WebhookRepository } from './webhook.repository';
import { WebhookService } from './webhook.service';

@Module({
  imports: [PrismaModule],
  providers: [WebhookService, WebhookDeliveryService, WebhookRepository, WebhookDeliveryRepository],
  exports: [WebhookService, WebhookDeliveryService, WebhookRepository],
})
export class WebhookModule {}
