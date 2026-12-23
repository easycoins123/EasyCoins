import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { generateId } from '../../common/crypto/tokens';
import { conflictError } from '../../common/errors/api-error';
import { AppLogger } from '../../common/logging/app-logger.service';
import { PrismaService } from '../../database/prisma.service';
import { DELIVERABLE_ORDER_STATES, QUEUE_INCLUDE } from './fulfillment.service';
import type { Operator } from './fulfillment.service';

/**
 * The operator's one-card-at-a-time screen.
 *
 * It answers one question, "what do I buy next", and covers the one outcome the
 * queue had no move for: the customer says the card is listed and it is not
 * there. Claiming, releasing and delivering stay in `FulfillmentService`.
 */
@Injectable()
export class OperatorWorkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: AppLogger,
  ) {}

  /**
   * The next listed card for this operator, and how many are left.
   *
   * A card they already hold comes first, so a refresh mid-purchase returns to
   * it. Read-only: nothing is claimed until the operator says so. An order
   * refunded while its card was listed is left out, because buying it would
   * give the coins away.
   */
  async next(operator: Operator, skip: readonly string[]) {
    const base: Prisma.FulfillmentWhereInput = {
      status: 'READY',
      id: { notIn: [...skip] },
      order: { status: { in: [...DELIVERABLE_ORDER_STATES] } },
      customerInstruction: { path: ['kind'], equals: 'TRADE' },
    };
    const first = (operatorId: string | null) =>
      this.prisma.fulfillment.findFirst({
        where: { ...base, operatorId },
        orderBy: [{ readyAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
        include: QUEUE_INCLUDE,
      });

    const [held, open, remaining] = await Promise.all([
      first(operator.name),
      first(null),
      this.prisma.fulfillment.count({
        where: { ...base, OR: [{ operatorId: operator.name }, { operatorId: null }] },
      }),
    ]);

    return { job: held ?? open, remaining };
  }

  /**
   * Hands a listed card back to the customer: "we could not find it, list again".
   *
   * Not a failure. The order is still good and the customer can fix it in a
   * minute, so the job returns to `WAITING_FOR_CUSTOMER` with the reason beside
   * the instruction they are already reading. The alert stamps are cleared, so
   * the next listing buzzes the operators like the first one did.
   *
   * Only the operator holding the job may do this. Anyone else has not looked.
   */
  async returnToCustomer(
    fulfillmentId: string,
    reason: { he: string; en?: string },
    operator: Operator,
  ) {
    const job = await this.prisma.runInTransaction(async (tx) => {
      const held = await tx.fulfillment.findFirst({
        where: { id: fulfillmentId, status: 'READY', operatorId: operator.name },
      });
      const instruction = held?.customerInstruction;
      if (!held || !instruction || typeof instruction !== 'object' || Array.isArray(instruction)) {
        throw conflictError('only a listed card you are holding can be returned', 'NOT_HOLDER');
      }

      const returned = await tx.fulfillment.updateMany({
        where: { id: fulfillmentId, status: 'READY', operatorId: operator.name },
        data: {
          status: 'WAITING_FOR_CUSTOMER',
          operatorId: null,
          customerInstruction: {
            ...instruction,
            returnReason: { he: reason.he, ...(reason.en ? { en: reason.en } : {}) },
          },
          readyAt: null,
          readyAlertedAt: null,
          lateAlertedAt: null,
        },
      });
      if (returned.count !== 1) {
        throw conflictError('the fulfillment was changed by someone else', 'STALE');
      }

      await tx.orderItem.update({
        where: { id: held.orderItemId },
        data: { fulfillmentStatus: 'WAITING_FOR_CUSTOMER' },
      });
      await tx.fulfillmentEvent.create({
        data: {
          id: generateId('fev'),
          fulfillmentId,
          type: 'RETURNED_TO_CUSTOMER',
          statusBefore: 'READY',
          statusAfter: 'WAITING_FOR_CUSTOMER',
          detail: { reason: reason.he },
          actorType: 'OPERATOR',
          actorId: operator.name,
        },
      });
      await tx.auditLog.create({
        data: {
          eventType: 'fulfillment.returned_to_customer',
          entityType: 'fulfillment',
          entityId: fulfillmentId,
          actorType: 'OPERATOR',
          actorId: operator.name,
          afterState: { status: 'WAITING_FOR_CUSTOMER' },
        },
      });

      return tx.fulfillment.findUniqueOrThrow({ where: { id: fulfillmentId } });
    });

    this.logger.info('listed card returned to the customer', {
      fulfillmentId,
      orderId: job.orderId,
      operator: operator.name,
    });
    return job;
  }
}
