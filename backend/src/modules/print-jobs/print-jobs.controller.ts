import { Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/auth.middleware';
import { prisma } from '../../services/prisma.service';
import { PrintJobKind, PrintJobStatus, Role } from '@prisma/client';
import { emitToLiveOrders } from '../../services/socket.service';
import { notifyKitchenPrintFailure, printFailureSentence } from '../../services/printer.service';
import { recordAudit } from '../../services/audit.service';
import { logger } from '../../utils/logger';
import { getPrinterRegistry } from '../../services/printer.service';
import { queueOrderReprint } from '../../services/print-job-reprint.service';

const AGENT_RETRY_BACKOFF_MS = 5_000;

// Claim a print job (Agent -> Backend)
export async function claimPrintJob(req: AuthenticatedRequest, res: Response) {
  const { jobId } = req.params;
  const printAgentId = (req as any).agentId;

  if (!printAgentId) {
    return res.status(401).json({ error: 'Agent authentication required' });
  }

  // Fetch agent to verify station authorization
  const agent = await prisma.printAgent.findUnique({ where: { id: printAgentId } });
  
  if (!agent) {
    return res.status(401).json({ error: 'Agent not found' });
  }

  if (agent.isRevoked) {
    return res.status(401).json({ error: 'Agent has been revoked' });
  }

  // Fetch job to verify it exists and check authorization BEFORE claiming
  const job = await prisma.printJob.findUnique({ where: { id: jobId } });

  if (!job) {
    return res.status(404).json({ error: 'Print job not found' });
  }

  // SECURITY: Verify job belongs to agent's assigned station
  if (job.station !== agent.station) {
    logger.warn({ 
      agentId: agent.id, 
      agentStation: agent.station, 
      jobStation: job.station, 
      jobId 
    }, 'Agent attempted to claim job from unauthorized station');
    return res.status(403).json({ error: 'Job does not belong to your assigned station' });
  }

  // SECURITY: Verify job transport matches
  if (!['USB', 'BLUETOOTH'].includes(job.transport as string)) {
    return res.status(400).json({ error: 'Job is not a valid hardware print job' });
  }

  // Optimistic locking: Update where status is QUEUED
  const updateResult = await prisma.printJob.updateMany({
    where: {
      id: jobId,
      status: PrintJobStatus.QUEUED,
      station: agent.station, // Double-check station in atomic update
      OR: [{ queuedAt: null }, { queuedAt: { lte: new Date() } }],
    },
    data: {
      status: PrintJobStatus.PRINTING,
      claimedById: printAgentId,
      claimedAt: new Date(), // Record claim timestamp for lease tracking
      lastAttemptAt: new Date(),
      attempts: { increment: 1 },
    },
  });

  if (updateResult.count === 0) {
    logger.debug({ jobId, agentId: agent.id }, 'Job already claimed or not queued');
    return res.status(409).json({ error: 'Job already claimed or not queued' });
  }

  const claimedJob = await prisma.printJob.findUnique({ where: { id: jobId } });
  
  logger.info({ 
    jobId, 
    agentId: agent.id, 
    agentName: agent.name, 
    station: agent.station,
    orderId: claimedJob?.orderId 
  }, 'Print job claimed by agent');

  return res.status(200).json(claimedJob);
}

export async function ackPrintJob(req: AuthenticatedRequest, res: Response) {
  const { jobId } = req.params;
  const { status, error } = req.body;
  const printAgentId = (req as any).agentId;

  if (!printAgentId) {
    return res.status(401).json({ error: 'Agent authentication required' });
  }

  // Validate status
  if (status !== 'PRINTED' && status !== 'FAILED') {
    return res.status(400).json({ error: 'Status must be PRINTED or FAILED' });
  }

  // Fetch agent for logging and verification
  const agent = await prisma.printAgent.findUnique({ where: { id: printAgentId } });
  
  if (!agent) {
    return res.status(401).json({ error: 'Agent not found' });
  }

  if (agent.isRevoked) {
    return res.status(401).json({ error: 'Agent has been revoked' });
  }

  const job = await prisma.printJob.findUnique({ where: { id: jobId } });
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }

  // SECURITY: Verify job was claimed by THIS agent
  if (job.claimedById !== printAgentId) {
    logger.warn({ 
      jobId, 
      jobClaimedBy: job.claimedById, 
      attemptedBy: printAgentId,
      agentName: agent.name 
    }, 'Agent attempted to ACK job claimed by another agent');
    return res.status(403).json({ error: 'Job was not claimed by your agent' });
  }

  // SECURITY: Additional station verification
  if (job.station !== agent.station) {
    logger.warn({ 
      jobId, 
      jobStation: job.station, 
      agentStation: agent.station,
      agentName: agent.name 
    }, 'Agent attempted to ACK job from unauthorized station');
    return res.status(403).json({ error: 'Job does not belong to your assigned station' });
  }

  // IDEMPOTENCY: Allow re-ACK if already in the same terminal state
  const updatedStatus = status === 'PRINTED' ? PrintJobStatus.PRINTED : PrintJobStatus.FAILED;
  
  if (job.status === updatedStatus) {
    // Already in this state - idempotent success
    logger.debug({ jobId, status: updatedStatus, agentId: agent.id }, 'Idempotent ACK - job already in requested state');
    return res.status(200).json({ success: true, idempotent: true });
  }

  // Verify job is in a claimable state
  if (job.status !== PrintJobStatus.PRINTING) {
    logger.warn({ 
      jobId, 
      currentStatus: job.status, 
      requestedStatus: updatedStatus,
      agentId: agent.id 
    }, 'Attempted to ACK job not in PRINTING state');
    return res.status(400).json({ error: `Cannot ACK job in ${job.status} state` });
  }

  // Agents send the raw spooler/driver text. Store and broadcast the sentence
  // staff can act on; the raw error is already in the agent log.
  const plainError = error ? printFailureSentence(error) : null;

  const attemptedAt = new Date();
  const shouldRequeue = status === 'FAILED' && job.attempts < job.maxAttempts;
  const retryAt = shouldRequeue ? new Date(attemptedAt.getTime() + AGENT_RETRY_BACKOFF_MS) : null;
  const transition = await prisma.printJob.updateMany({
    where: { id: jobId, status: PrintJobStatus.PRINTING, claimedById: printAgentId },
    data: shouldRequeue
      ? {
          status: PrintJobStatus.QUEUED,
          lastError: plainError,
          printedAt: null,
          claimedById: null,
          claimedAt: null,
          lastAttemptAt: attemptedAt,
          queuedAt: retryAt,
        }
      : {
          status: updatedStatus,
          lastError: plainError,
          printedAt: updatedStatus === PrintJobStatus.PRINTED ? attemptedAt : null,
          lastAttemptAt: attemptedAt,
        },
  });
  if (transition.count !== 1) return res.status(409).json({ error: 'Print job changed before acknowledgement.' });

  logger.info({ 
    jobId, 
    status: updatedStatus, 
    agentId: agent.id, 
    agentName: agent.name,
    station: agent.station,
    orderId: job.orderId,
    attempts: job.attempts,
    error: error || null
  }, 'Print job acknowledged by agent');

  const kind = job.kind ?? PrintJobKind.KITCHEN_TICKET;
  const visibleStatus = shouldRequeue ? PrintJobStatus.QUEUED : updatedStatus;
  emitToLiveOrders('printJob:updated', {
    jobId,
    orderId: job.orderId,
    status: visibleStatus,
    error: plainError ?? undefined,
    kind,
  });

  if (shouldRequeue) {
    emitToLiveOrders('printJob:queued', {
      printJobId: job.id,
      orderId: job.orderId,
      station: job.station,
      kind,
      queuedAt: retryAt?.toISOString(),
    });
    return res.status(200).json({ success: true });
  }

  if (updatedStatus === PrintJobStatus.FAILED && job.orderId && kind !== PrintJobKind.TEST) {
    const order = await prisma.order.findUnique({
      where: { id: job.orderId },
      select: { id: true, tableNumber: true },
    });
    const deviceLabel = job.printerMacAddress
      || [job.printerVendorId, job.printerProductId].filter(Boolean).join(':')
      || null;
    await notifyKitchenPrintFailure(
      order ?? { id: job.orderId, tableNumber: null },
      plainError ?? 'the printer reported a failure',
      deviceLabel,
      kind === PrintJobKind.RECEIPT ? PrintJobKind.RECEIPT : PrintJobKind.KITCHEN_TICKET,
    );
  }

  return res.status(200).json({ success: true });
}

// Fetch pending jobs for an agent's station
export async function getPendingJobs(req: AuthenticatedRequest, res: Response) {
  const printAgentId = (req as any).agentId;
  const agent = await prisma.printAgent.findUnique({ where: { id: printAgentId } });
  
  if (!agent) {
    return res.status(401).json({ error: 'Agent not found' });
  }

  if (agent.isRevoked) {
    return res.status(401).json({ error: 'Agent has been revoked' });
  }

  // SECURITY: Agent can ONLY access jobs for its assigned station.
  const jobs = await prisma.printJob.findMany({
    where: {
      status: PrintJobStatus.QUEUED,
      station: agent.station, // Enforce agent's assigned station
      transport: { in: ['USB', 'BLUETOOTH'] },
      OR: [{ queuedAt: null }, { queuedAt: { lte: new Date() } }],
    },
    orderBy: { createdAt: 'asc' },
    take: 50, // Limit batch size to prevent overwhelming agent
  });

  logger.debug({ 
    agentId: agent.id, 
    agentName: agent.name, 
    station: agent.station, 
    jobCount: jobs.length 
  }, 'Agent fetched pending jobs');

  const printer = (await getPrinterRegistry()).find((item) => item.station === agent.station);
  return res.status(200).json(jobs.map((job) => ({
    ...job,
    printerName: printer?.deviceName ?? null,
    printerIp: printer?.ip ?? null,
    printerPort: printer?.port ?? null,
  })));
}

// Fetch pending jobs for frontend clients (WebUSB/WebBluetooth)
export async function getFrontendPendingJobs(req: AuthenticatedRequest, res: Response) {
  try {
    const jobs = await prisma.printJob.findMany({
      where: {
        status: PrintJobStatus.QUEUED,
        transport: { in: ['BLUETOOTH', 'USB'] },
        OR: [{ queuedAt: null }, { queuedAt: { lte: new Date() } }],
      },
      orderBy: { queuedAt: 'asc' },
      take: 20,
      select: {
        id: true,
        station: true,
        transport: true,
        printerMacAddress: true,
        printerVendorId: true,
        printerProductId: true,
        createdAt: true,
        queuedAt: true,
      },
    });
    return res.status(200).json(jobs);
  } catch (error: any) {
    logger.error({ error: error.message || error, stack: error.stack }, 'Failed to fetch frontend pending print jobs');
    return res.status(500).json({ error: 'Failed to fetch pending print jobs', details: error.message });
  }
}

export async function claimFrontendPrintJob(req: AuthenticatedRequest, res: Response) {
  const { jobId } = req.params;
  const { clientId } = req.body;
  if (typeof clientId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId)) {
    return res.status(400).json({ error: 'clientId must be a UUID v4.' });
  }
  const result = await prisma.printJob.updateMany({
    where: {
      id: jobId,
      status: PrintJobStatus.QUEUED,
      transport: { in: ['USB', 'BLUETOOTH'] },
      OR: [{ queuedAt: null }, { queuedAt: { lte: new Date() } }],
    },
    data: {
      status: PrintJobStatus.PRINTING,
      claimedAt: new Date(),
      claimedByUserId: req.user!.userId,
      claimedByClientId: clientId,
      attempts: { increment: 1 },
    },
  });
  if (result.count !== 1) return res.status(409).json({ error: 'Print job was already claimed.' });
  const job = await prisma.printJob.findUnique({ where: { id: jobId }, select: { id: true, status: true, claimedAt: true } });
  return res.status(200).json(job);
}

export async function getFrontendPrintPayload(req: AuthenticatedRequest, res: Response) {
  const { jobId } = req.params;
  const clientId = req.query.clientId;
  const job = await prisma.printJob.findUnique({ where: { id: jobId } });
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (
    job.status !== PrintJobStatus.PRINTING
    || job.claimedByUserId !== req.user!.userId
    || typeof clientId !== 'string'
    || job.claimedByClientId !== clientId
  ) return res.status(403).json({ error: 'This client does not hold the print job lease.' });
  return res.status(200).json({ payloadBase64: job.payloadBase64 });
}

// ACK print job from frontend
export async function ackFrontendPrintJob(req: AuthenticatedRequest, res: Response) {
  try {
    const { jobId } = req.params;
    const { status, error, clientId } = req.body;

    if (status !== 'PRINTED' && status !== 'FAILED') {
      return res.status(400).json({ error: 'Status must be PRINTED or FAILED' });
    }
    if (typeof clientId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId)) {
      return res.status(400).json({ error: 'clientId must be a UUID v4.' });
    }
    const userId = req.user!.userId;

    const job = await prisma.printJob.findUnique({ where: { id: jobId } });
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const updatedStatus = status === 'PRINTED' ? PrintJobStatus.PRINTED : PrintJobStatus.FAILED;
    // The browser sends its own plain-English copy; a stale or third-party
    // client may still send a raw DOMException, so normalise here as well.
    const plainError = error ? printFailureSentence(error) : null;

    const isClaimer = job.claimedByUserId === userId && job.claimedByClientId === clientId;
    if (job.status === PrintJobStatus.PRINTED && updatedStatus === PrintJobStatus.PRINTED && isClaimer) {
      await recordAudit({ actorId: userId, actionType: 'FRONTEND_PRINT_ACK', targetType: 'PrintJob', targetId: jobId, details: { status, clientId } });
      return res.status(200).json({ success: true, idempotent: true });
    }
    const recoveredLeaseAck = job.status === PrintJobStatus.QUEUED
      && updatedStatus === PrintJobStatus.PRINTED
      && isClaimer;
    if ((job.status !== PrintJobStatus.PRINTING && !recoveredLeaseAck) || !isClaimer) {
      return res.status(403).json({ error: 'Only the client holding this print job lease can acknowledge it.' });
    }

    const leaseWhere = {
      id: jobId,
      claimedByUserId: userId,
      claimedByClientId: clientId,
    };
    let transition = await prisma.printJob.updateMany({
      where: { ...leaseWhere, status: recoveredLeaseAck ? PrintJobStatus.QUEUED : PrintJobStatus.PRINTING },
      data: {
        status: updatedStatus,
        lastError: plainError,
        printedAt: updatedStatus === PrintJobStatus.PRINTED ? new Date() : null,
        attempts: { increment: 1 },
      },
    });
    // Recovery may win the first atomic update. It preserves the browser lease,
    // so accept a successful physical print ACK from that same lease while the
    // job is queued, before another client claims it.
    if (transition.count !== 1 && updatedStatus === PrintJobStatus.PRINTED) {
      transition = await prisma.printJob.updateMany({
        where: { ...leaseWhere, status: PrintJobStatus.QUEUED },
        data: { status: PrintJobStatus.PRINTED, lastError: null, printedAt: new Date() },
      });
    }
    if (transition.count !== 1) return res.status(409).json({ error: 'Print job lease changed before acknowledgement.' });

    await recordAudit({ actorId: userId, actionType: 'FRONTEND_PRINT_ACK', targetType: 'PrintJob', targetId: jobId, details: { status, clientId } });

    emitToLiveOrders('printJob:updated', {
      jobId,
      orderId: job.orderId,
      status: updatedStatus,
      error: plainError ?? undefined,
      kind: job.kind ?? PrintJobKind.KITCHEN_TICKET,
    });

    // A failed ticket must tell a human: the order stays on the Tickets page,
    // the cashier gets a banner, and Owner/Manager get a notification.
    if (updatedStatus === PrintJobStatus.FAILED && job.orderId && job.kind !== PrintJobKind.TEST) {
      const order = job.orderId
        ? await prisma.order.findUnique({
            where: { id: job.orderId },
            select: { id: true, tableNumber: true },
          })
        : null;
      const deviceLabel =
        job.printerMacAddress ||
        [job.printerVendorId, job.printerProductId].filter(Boolean).join(':') ||
        null;

      await notifyKitchenPrintFailure(
        order ?? { id: job.orderId ?? jobId, tableNumber: null },
        error || 'the printer reported a failure',
        deviceLabel,
        job.kind === PrintJobKind.RECEIPT ? PrintJobKind.RECEIPT : PrintJobKind.KITCHEN_TICKET,
      );
    }

    return res.status(200).json({ success: true });
  } catch (error: any) {
    logger.error({ error: error.message || error, stack: error.stack }, 'Failed to acknowledge frontend print job');
    return res.status(500).json({ error: 'Failed to acknowledge print job', details: error.message });
  }
}

// Retry a failed print job (Owner/Manager only)
export async function retryPrintJob(req: AuthenticatedRequest, res: Response) {
  const { jobId } = req.params;
  const userId = req.user!.userId;

  const job = await prisma.printJob.findUnique({ where: { id: jobId } });
  
  if (!job) {
    return res.status(404).json({ error: 'Print job not found' });
  }

  if (job.status !== PrintJobStatus.FAILED) {
    return res.status(400).json({ error: 'Only FAILED jobs can be retried' });
  }

  if (job.attempts >= job.maxAttempts) {
    return res.status(400).json({ error: 'Maximum retry attempts exceeded' });
  }

  // Reset job to QUEUED
  const updated = await prisma.printJob.updateMany({
    where: { id: jobId, status: PrintJobStatus.FAILED },
    data: {
      status: PrintJobStatus.QUEUED,
      lastError: null,
      claimedById: null,
      claimedAt: null,
      queuedAt: new Date(),
    },
  });
  if (updated.count !== 1) return res.status(409).json({ error: 'Print job changed before retry.' });
  const retriedJob = await prisma.printJob.findUnique({ where: { id: jobId } });

  // Audit the retry
  await recordAudit({
    actorId: userId,
    actionType: 'PRINT_JOB_RETRY',
    targetType: 'PrintJob',
    targetId: jobId,
    details: { orderId: job.orderId, station: job.station },
  });

  logger.info({ userId, jobId, station: job.station }, 'Print job retry requested');

  emitToLiveOrders('printJob:retry', { jobId, orderId: job.orderId, station: job.station });

  return res.status(200).json(retriedJob);
}

// Reprint an order (creates new print job)
export async function reprintOrder(req: AuthenticatedRequest, res: Response) {
  const { orderId } = req.params;
  const kind = req.body?.kind === 'RECEIPT' ? 'RECEIPT' : 'KITCHEN_TICKET';
  const result = await queueOrderReprint(orderId, req.user!, req.body?.force === true, kind);
  if ('error' in result) return res.status(result.status).json({ error: result.error });
  return res.status(201).json({ ...result.job, deduplicated: result.deduplicated });
}
