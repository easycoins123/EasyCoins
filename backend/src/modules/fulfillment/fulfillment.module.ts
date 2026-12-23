import { Module } from '@nestjs/common';

import { AutoFulfillmentService } from './auto-fulfillment.service';
import { FulfillmentService } from './fulfillment.service';
import { OperatorAlertService } from './operator-alert.service';
import { OperatorWorkService } from './operator-work.service';

/**
 * Fulfillment has no controller of its own.
 *
 * Customers reach it through the order endpoints and operators through the
 * admin API, so the module exports a service and owns no routes. Keeping the
 * state machine out of both controllers is what stops the two from drifting
 * into disagreeing about what a delivered order is.
 */
@Module({
  providers: [FulfillmentService, AutoFulfillmentService, OperatorAlertService, OperatorWorkService],
  exports: [FulfillmentService, AutoFulfillmentService, OperatorAlertService, OperatorWorkService],
})
export class FulfillmentModule {}
