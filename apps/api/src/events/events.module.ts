import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthClientModule } from 'src/auth/auth-client.module';
import { EventsController } from './events.controller';
import { RedisPubSubService } from './redis-pubsub.service';
import { StreamCredentialCheck } from './stream-credential-check';

@Global()
@Module({
  imports: [ConfigModule, AuthClientModule],
  controllers: [EventsController],
  providers: [RedisPubSubService, StreamCredentialCheck],
  exports: [RedisPubSubService],
})
export class EventsModule {}
