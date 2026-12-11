import { PaymentMethod, PrintJobKind, PrintJobStatus, Role } from '@prisma/client';
import { prisma } from './prisma.service';
import { buildEscPosCustomerReceipt, enqueueKitchenPrintJob, getPrinterRegistry, repeatEscPosCopies, resolveKitchenPrinter } from './printer.service';
import { getReceiptSettings } from './receipt-settings.service';
import { emitToLiveOrders } from './socket.service';
import { recordAudit } from './audit.service';

export async function queueOrderReprint(
  orderId: string,
  actor: { userId: string; role: Role },
  force = false,
  kind: 'KITCHEN_TICKET' | 'RECEIPT' = 'KITCHEN_TICKET',
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { waiter: { select: { id: true, name: true } } },
  });
  if (!order) return { status: 404 as const, error: 'Order not found.' };
  if (order.status === 'CANCELLED' && !(force && (actor.role === Role.OWNER || actor.role === Role.MANAGER))) {
    return { status: 409 as const, error: 'Cancelled orders cannot be reprinted without manager or owner override.' };
  }
  if (kind === 'RECEIPT' && (!order.isPaid || order.settlementStatus !== 'SETTLED')) {
    return { status: 409 as const, error: 'Only paid orders can have a receipt reprinted.' };
  }

  const dedupeCutoff = new Date(Date.now() - 10_000);
  const existing = await prisma.printJob.findFirst({
    where: {
      orderId,
      kind: kind === 'RECEIPT' ? PrintJobKind.RECEIPT : PrintJobKind.KITCHEN_TICKET,
      status: { in: [PrintJobStatus.QUEUED, PrintJobStatus.PRINTING] },
      queuedAt: { gte: dedupeCutoff },
    },
    orderBy: { queuedAt: 'desc' },
  });
  if (existing) return { status: 201 as const, job: existing, deduplicated: true };

  let job;
  if (kind === 'RECEIPT') {
    const printer = resolveKitchenPrinter(await getPrinterRegistry());
    if (!printer) return { status: 409 as const, error: 'No printer is configured for receipts.' };
    const settlement = await prisma.settlement.findFirst({
      where: { orderId, method: { not: PaymentMethod.NONE }, reference: { not: 'VOID' } },
      orderBy: { createdAt: 'desc' },
      include: { recordedBy: { select: { name: true } } },
    });
    if (!settlement) return { status: 409 as const, error: 'No payment record exists for this order.' };
    const settings = await getReceiptSettings();
    const receipt = buildEscPosCustomerReceipt({
      clientOrderId: order.clientOrderId,
      createdAt: order.createdAt,
      items: order.items as any,
      totalAmount: order.totalAmount,
    }, {
      method: settlement.method,
      amountPaid: settlement.amountMinor,
      cashierName: settlement.recordedBy.name,
      paidAt: settlement.createdAt,
    }, settings);
    const payloadBase64 = repeatEscPosCopies(receipt, settings.copies).toString('base64');
    const created = await prisma.printJob.create({
      data: {
        orderId,
        station: printer.station,
        transport: printer.transport,
        kind: PrintJobKind.RECEIPT,
        printerMacAddress: printer.macAddress,
        printerVendorId: printer.vendorId,
        printerProductId: printer.productId,
        payloadBase64,
        status: PrintJobStatus.QUEUED,
        queuedAt: new Date(),
      },
    });
    job = created;
  } else {
    job = await enqueueKitchenPrintJob(prisma, {
      id: order.id,
      clientOrderId: order.clientOrderId,
      tableNumber: order.tableNumber,
      waiterName: order.waiter?.name || 'Staff',
      createdAt: order.createdAt,
      items: order.items as any,
    });
  }
  if (!job) return { status: 409 as const, error: 'No printer is configured for kitchen tickets.' };

  await recordAudit({
    actorId: actor.userId,
    actionType: 'ORDER_REPRINT',
    targetType: 'Order',
    targetId: orderId,
    details: { printJobId: job.id, station: job.station, transport: job.transport, kind, forceCancelled: force && order.status === 'CANCELLED' },
  });
  emitToLiveOrders('printJob:queued', { printJobId: job.id, orderId, station: job.station, kind });
  return { status: 201 as const, job, deduplicated: false };
}
