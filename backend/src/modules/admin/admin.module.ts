import { Module } from '@nestjs/common';

import { RateLimitService } from '../../common/rate-limit/rate-limit.service';
import { FulfillmentModule } from '../fulfillment/fulfillment.module';
import { AdminAuthGuard } from './admin-auth.guard';
import { AdminController } from './admin.controller';

@Module({
  imports: [FulfillmentModule],
  controllers: [AdminController],
  providers: [AdminAuthGuard, RateLimitService],
})
export class AdminModule {}
