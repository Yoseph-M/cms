/**
 * Print Jobs and Windows Print Agent Tests
 * 
 * Tests for kitchen ticket printing with Windows Print Agent integration
 */

import request from 'supertest';
import { app } from '../src/app';
import { prisma } from '../src/services/prisma.service';
import { Role, OrderStatus, PrintJobKind, PrintJobStatus, PrintTransport } from '@prisma/client';
import crypto from 'crypto';
import { hashPassword } from '../src/utils/security';
import { cleanDb } from './helpers';
import { printDispatchService } from '../src/services/print-dispatch.service';
import { printJobRecoveryService } from '../src/services/print-job-recovery.service';
import * as socketService from '../src/services/socket.service';

// Simple helper to create test users. Accounts log in with a username.
async function createTestUser(role: Role, phone?: string) {
  const phoneNum = phone || `+1555${Date.now()}${Math.random().toString().slice(2, 5)}`;
  return prisma.user.create({
    data: {
      name: `Test ${role}`,
      role,
      phone: phoneNum,
      username: `${role.toLowerCase()}-${Math.random().toString(36).slice(2, 10)}`,
      passwordHash: await hashPassword('password123'),
      salaryAmount: 3000,
    },
  });
}

// Simple helper to login
async function loginTestUser(username: string): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ username, password: 'password123' });
  return res.body.accessToken;
}

// Simple helper to create menu item
async function createTestMenuItem(data: { name: string; price: number }) {
  return prisma.menuItem.create({
    data: {
      name: data.name,
      category: 'FOOD',
      price: data.price,
      isAvailable: true,
    },
  });
}

// Helper to create a print job for a station. The order service queues a NETWORK
// job from the configured printer, while agents only ever claim hardware jobs
// (USB/Bluetooth), so the claim-path tests create their jobs explicitly.
async function createTestPrintJob(
  orderId: string,
  overrides: {
    station?: string;
    transport?: PrintTransport;
    status?: PrintJobStatus;
    kind?: PrintJobKind;
    attempts?: number;
    maxAttempts?: number;
    queuedAt?: Date | null;
  } = {},
) {
  return prisma.printJob.create({
    data: {
      orderId,
      station: overrides.station || 'kitchen',
      transport: overrides.transport || PrintTransport.USB,
      payloadBase64: Buffer.from('test ticket').toString('base64'),
      status: overrides.status || PrintJobStatus.QUEUED,
      ...(overrides.kind ? { kind: overrides.kind } : {}),
      ...(overrides.attempts !== undefined ? { attempts: overrides.attempts } : {}),
      ...(overrides.maxAttempts !== undefined ? { maxAttempts: overrides.maxAttempts } : {}),
      queuedAt: overrides.queuedAt === undefined ? new Date() : overrides.queuedAt,
    },
  });
}

// Simple helper to create order
async function createTestOrder(data: { items: any[]; waiterId?: string }) {
  const waiter = data.waiterId ? await prisma.user.findUnique({ where: { id: data.waiterId } }) :
    await createTestUser(Role.WAITER);
  
  return prisma.order.create({
    data: {
      clientOrderId: crypto.randomUUID(),
      tableNumber: '1',
      waiterId: waiter!.id,
      items: data.items,
      totalAmount: data.items.reduce((sum: number, item: any) => sum + item.unitPrice * item.quantity, 0),
      status: OrderStatus.SUBMITTED,
    },
  });
}

describe('Print Jobs and Print Agents', () => {
  let ownerToken: string;
  let managerToken: string;
  let cashierToken: string;
  let waiterToken: string;
  let ownerId: string;

  let testAgentToken: string;
  let testAgentId: string;
  let testAgentTokenHash: string;

  beforeAll(async () => {
    // Create users
    const owner = await createTestUser(Role.OWNER, '+15551000001');
    const manager = await createTestUser(Role.MANAGER, '+15551000002');
    const cashier = await createTestUser(Role.CASHIER, '+15551000003');
    const waiter = await createTestUser(Role.WAITER, '+15551000004');

    ownerId = owner.id;
    ownerToken = await loginTestUser(owner.username!);
    managerToken = await loginTestUser(manager.username!);
    cashierToken = await loginTestUser(cashier.username!);
    waiterToken = await loginTestUser(waiter.username!);

    // Configure a server-side network kitchen printer
    await prisma.printerStation.deleteMany({});
    await prisma.printerStation.create({
      data: {
        station: 'kitchen',
        transport: PrintTransport.NETWORK,
        ip: '192.168.1.100',
        port: 9100,
      },
    });
  });

  afterAll(async () => {
    // cleanDb handles the relation-safe teardown order for every domain model;
    // print agents/jobs are not part of it yet, so clear them first.
    await prisma.printJob.deleteMany({});
    await prisma.printAgent.deleteMany({});
    await cleanDb();
  });

  describe('Print Agent Registration', () => {
    it('should allow Owner to register a print agent with station assignment', async () => {
      const res = await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Test Agent 1', station: 'kitchen' })
        .expect(201);

      expect(res.body.agent).toBeDefined();
      expect(res.body.agent.name).toBe('Test Agent 1');
      expect(res.body.agent.station).toBe('kitchen');
      expect(res.body.token).toBeDefined();
      expect(res.body.token).toHaveLength(64);

      testAgentToken = res.body.token;
      testAgentId = res.body.agent.id;
      testAgentTokenHash = crypto.createHash('sha256').update(testAgentToken).digest('hex');
    });

    it('should require station during agent registration', async () => {
      await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Test Agent Without Station' })
        .expect(400);
    });

    it('should validate station is one of the allowed values', async () => {
      await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Test Agent Invalid', station: 'invalid_station' })
        .expect(400);
    });

    it('should prevent duplicate agent names', async () => {
      await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Test Agent 1', station: 'bar' })
        .expect(409);
    });

    it('should prevent Manager from registering agents', async () => {
      await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ name: 'Test Agent 2', station: 'kitchen' })
        .expect(403);
    });

    it('should validate agent name', async () => {
      await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: '', station: 'kitchen' })
        .expect(400);
    });
  });

  describe('Print Agent Authentication', () => {
    it('should reject requests without agent token', async () => {
      await request(app)
        .get('/api/print-jobs/pending')
        .expect(401);
    });

    it('should reject requests with invalid agent token', async () => {
      await request(app)
        .get('/api/print-jobs/pending')
        .set('X-Agent-Token', 'invalid-token-123')
        .expect(401);
    });

    it('should accept requests with valid agent token', async () => {
      const res = await request(app)
        .get('/api/print-jobs/pending')
        .set('X-Agent-Token', testAgentToken)
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
    });

    it('should update agent heartbeat on valid requests', async () => {
      const before = await prisma.printAgent.findUnique({ where: { id: testAgentId } });
      
      await request(app)
        .get('/api/print-jobs/pending')
        .set('X-Agent-Token', testAgentToken)
        .expect(200);

      const after = await prisma.printAgent.findUnique({ where: { id: testAgentId } });
      
      expect(after!.lastHeartbeat!.getTime()).toBeGreaterThan(before!.lastHeartbeat?.getTime() || 0);
    });
  });

  describe('Mongo ObjectId route validation', () => {
    it('rejects malformed print-job and reprint order IDs with 400', async () => {
      await request(app)
        .post('/api/print-jobs/not-an-object-id/claim')
        .set('X-Agent-Token', testAgentToken)
        .expect(400);

      await request(app)
        .post('/api/print-jobs/reprint/not-an-object-id')
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(400);
    });
  });

  describe('Order Creation with Print Job', () => {
    let testItem1: any;
    let testOrder: any;

    beforeAll(async () => {
      testItem1 = await createTestMenuItem({ name: 'Burger', price: 1500 });
    });

    it('should create print job when order is created', async () => {
      const orderData = {
        clientOrderId: crypto.randomUUID(),
        tableNumber: '5',
        items: [{ menuItemId: testItem1.id, quantity: 2, notes: 'No onions' }],
      };

      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${waiterToken}`)
        .send(orderData)
        .expect(201);

      testOrder = res.body.order;

      // Check that a print job was created
      const printJobs = await prisma.printJob.findMany({
        where: { orderId: testOrder.id },
      });

      expect(printJobs).toHaveLength(1);
      expect(printJobs[0].station).toBe('kitchen');
      expect(printJobs[0].transport).toBe(PrintTransport.NETWORK);
      expect(printJobs[0].status).toBe(PrintJobStatus.QUEUED);
      expect(printJobs[0].payloadBase64).toBeDefined();
    });

    it('should not create duplicate print job on idempotent order creation', async () => {
      const orderData = {
        clientOrderId: testOrder.clientOrderId,
        tableNumber: '5',
        items: [{ menuItemId: testItem1.id, quantity: 2 }],
      };

      await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${waiterToken}`)
        .send(orderData)
        .expect(200);

      const printJobs = await prisma.printJob.findMany({
        where: { orderId: testOrder.id },
      });

      expect(printJobs).toHaveLength(1);
    });
  });

  describe('Print Job Claiming (Agent)', () => {
    let pendingJob: any;

    beforeAll(async () => {
      const item = await createTestMenuItem({ name: 'Agent Claim Burger', price: 700 });
      const waiter = await createTestUser(Role.WAITER);
      const order = await createTestOrder({
        items: [{ menuItemId: item.id, name: item.name, unitPrice: item.price, quantity: 1 }],
        waiterId: waiter.id,
      });
      pendingJob = await createTestPrintJob(order.id, {
        station: 'kitchen',
        transport: PrintTransport.USB,
      });
    });

    it('should allow agent to fetch pending jobs for its station', async () => {
      const res = await request(app)
        .get('/api/print-jobs/pending')
        .set('X-Agent-Token', testAgentToken)
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThan(0);
      expect(res.body[0].status).toBe(PrintJobStatus.QUEUED);
      // All jobs should be for kitchen station (agent's assigned station)
      expect(res.body.every((job: any) => job.station === 'kitchen')).toBe(true);
    });

    it('should not return jobs from other stations', async () => {
      // Create a bar station job
      const barItem = await createTestMenuItem({ name: 'Cocktail', price: 1200 });
      const barWaiter = await createTestUser(Role.WAITER);
      const barOrder = await createTestOrder({
        items: [{ 
          menuItemId: barItem.id,
          name: barItem.name,
          unitPrice: barItem.price,
          quantity: 1 
        }],
        waiterId: barWaiter.id,
      });

      // Manually create a bar print job the agent could otherwise claim
      await createTestPrintJob(barOrder.id, {
        station: 'bar',
        transport: PrintTransport.USB,
      });

      const res = await request(app)
        .get('/api/print-jobs/pending')
        .set('X-Agent-Token', testAgentToken)
        .expect(200);

      // Should not include bar station jobs
      const barJobs = res.body.filter((job: any) => job.station === 'bar');
      expect(barJobs).toHaveLength(0);
    });

    it('should allow agent to claim a job from its station', async () => {
      const res = await request(app)
        .post(`/api/print-jobs/${pendingJob.id}/claim`)
        .set('X-Agent-Token', testAgentToken)
        .expect(200);

      expect(res.body.status).toBe(PrintJobStatus.PRINTING);
      expect(res.body.claimedById).toBe(testAgentId);
      expect(res.body.claimedAt).toBeDefined();
      expect(res.body.attempts).toBe(1);
    });

    it('should prevent agent from claiming job from different station', async () => {
      // Create another agent for bar station
      const barAgentRes = await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Bar Agent', station: 'bar' });

      const barAgentToken = barAgentRes.body.token;

      // Try to claim kitchen job with bar agent
      await request(app)
        .post(`/api/print-jobs/${pendingJob.id}/claim`)
        .set('X-Agent-Token', barAgentToken)
        .expect(403);
    });

    it('should prevent claiming already claimed job', async () => {
      await request(app)
        .post(`/api/print-jobs/${pendingJob.id}/claim`)
        .set('X-Agent-Token', testAgentToken)
        .expect(409);
    });

    it('should allow agent to acknowledge success', async () => {
      const res = await request(app)
        .post(`/api/print-jobs/${pendingJob.id}/ack`)
        .set('X-Agent-Token', testAgentToken)
        .send({ status: 'PRINTED' })
        .expect(200);

      expect(res.body.success).toBe(true);

      const updated = await prisma.printJob.findUnique({ where: { id: pendingJob.id } });
      expect(updated!.status).toBe(PrintJobStatus.PRINTED);
      expect(updated!.printedAt).not.toBeNull();
    });

    it('should be idempotent for duplicate ACK', async () => {
      const res = await request(app)
        .post(`/api/print-jobs/${pendingJob.id}/ack`)
        .set('X-Agent-Token', testAgentToken)
        .send({ status: 'PRINTED' })
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.idempotent).toBe(true);
    });
  });

  describe('Print Job Failure and Retry', () => {
    let failedJobId: string;

    beforeAll(async () => {
      // Create a test order
      const item = await createTestMenuItem({ name: 'Pizza', price: 2000 });
      const waiter = await createTestUser(Role.WAITER);
      const order = await createTestOrder({
        items: [{ 
          menuItemId: item.id, 
          name: item.name,
          unitPrice: item.price,
          quantity: 1 
        }],
        waiterId: waiter.id,
      });

      // Get the print job
      const job = await createTestPrintJob(order.id, {
        station: 'kitchen',
        transport: PrintTransport.USB,
        kind: PrintJobKind.KITCHEN_TICKET,
        maxAttempts: 1,
      });
      failedJobId = job.id;

      // Simulate failure
      await request(app)
        .post(`/api/print-jobs/${failedJobId}/claim`)
        .set('X-Agent-Token', testAgentToken);

      await request(app)
        .post(`/api/print-jobs/${failedJobId}/ack`)
        .set('X-Agent-Token', testAgentToken)
        .send({ status: 'FAILED', error: 'Printer offline' });
    });

    it('should store an agent failure as a plain-English sentence', async () => {
      const job = await prisma.printJob.findUnique({ where: { id: failedJobId } });

      // The agent reports "Printer offline"; staff should read the cause, not
      // the agent's log line.
      expect(job!.lastError).toBe('The printer is not reachable.');
      expect(job!.status).toBe(PrintJobStatus.FAILED);
    });

    it('should reject retry once the configured attempt limit is exhausted', async () => {
      await request(app)
        .post(`/api/print-jobs/${failedJobId}/retry`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(400);
    });

    it('should reject exhausted retry attempts for a Manager too', async () => {
      await request(app)
        .post(`/api/print-jobs/${failedJobId}/retry`)
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(400);
    });

    it('should prevent Cashier from retrying jobs', async () => {
      await request(app)
        .post(`/api/print-jobs/${failedJobId}/retry`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(403);
    });

    it('should prevent retrying non-failed jobs', async () => {
      // Set to PRINTED
      await prisma.printJob.update({
        where: { id: failedJobId },
        data: { status: PrintJobStatus.PRINTED },
      });

      await request(app)
        .post(`/api/print-jobs/${failedJobId}/retry`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(400);
    });
  });

  describe('Agent failure retry policy', () => {
    it('requeues explicit failures with backoff, then notifies once at the attempt limit', async () => {
      const order = await createTestOrder({ items: [] });
      const job = await createTestPrintJob(order.id, {
        kind: PrintJobKind.KITCHEN_TICKET,
        maxAttempts: 3,
      });
      const emitSpy = jest.spyOn(socketService, 'emitToLiveOrders');

      try {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const claim = await request(app)
            .post(`/api/print-jobs/${job.id}/claim`)
            .set('X-Agent-Token', testAgentToken)
            .expect(200);
          expect(claim.body.attempts).toBe(attempt);

          await request(app)
            .post(`/api/print-jobs/${job.id}/ack`)
            .set('X-Agent-Token', testAgentToken)
            .send({ status: 'FAILED', error: 'Printer offline' })
            .expect(200);

          const saved = await prisma.printJob.findUnique({ where: { id: job.id } });
          expect(saved!.lastError).toBe('The printer is not reachable.');
          expect(saved!.lastAttemptAt).not.toBeNull();

          const updatedEvent = emitSpy.mock.calls
            .filter(([event, payload]) => event === 'printJob:updated' && payload.jobId === job.id)
            .pop();
          expect(updatedEvent?.[1]).toMatchObject({
            jobId: job.id,
            orderId: order.id,
            kind: PrintJobKind.KITCHEN_TICKET,
            status: attempt < 3 ? PrintJobStatus.QUEUED : PrintJobStatus.FAILED,
          });

          if (attempt < 3) {
            expect(saved!.status).toBe(PrintJobStatus.QUEUED);
            expect(saved!.claimedById).toBeNull();
            expect(saved!.claimedAt).toBeNull();
            expect(saved!.queuedAt!.getTime()).toBeGreaterThan(saved!.lastAttemptAt!.getTime());
            expect(saved!.queuedAt!.getTime() - saved!.lastAttemptAt!.getTime()).toBeGreaterThanOrEqual(4_900);

            const queuedEvent = emitSpy.mock.calls
              .filter(([event, payload]) => event === 'printJob:queued' && payload.printJobId === job.id)
              .pop();
            expect(queuedEvent?.[1]).toMatchObject({ orderId: order.id, kind: PrintJobKind.KITCHEN_TICKET });

            expect(await prisma.notification.count({ where: { relatedId: order.id, type: 'PRINTER_FAILURE' } })).toBe(0);
            // Hold the job in its backoff window even if the integration test is slow.
            await prisma.printJob.update({ where: { id: job.id }, data: { queuedAt: new Date(Date.now() + 60_000) } });
            await request(app)
              .post(`/api/print-jobs/${job.id}/claim`)
              .set('X-Agent-Token', testAgentToken)
              .expect(409);
            await prisma.printJob.update({ where: { id: job.id }, data: { queuedAt: new Date(Date.now() - 1_000) } });
          } else {
            expect(saved!.status).toBe(PrintJobStatus.FAILED);
            const failures = await prisma.notification.findMany({ where: { relatedId: order.id, type: 'PRINTER_FAILURE' } });
            expect(failures).toHaveLength(1);
            expect(failures[0].message).toContain('kitchen ticket');

            const duplicateAck = await request(app)
              .post(`/api/print-jobs/${job.id}/ack`)
              .set('X-Agent-Token', testAgentToken)
              .send({ status: 'FAILED', error: 'Printer offline' })
              .expect(200);
            expect(duplicateAck.body.idempotent).toBe(true);
            expect(await prisma.notification.count({ where: { relatedId: order.id, type: 'PRINTER_FAILURE' } })).toBe(1);
          }
        }
      } finally {
        emitSpy.mockRestore();
      }
    });

    it('describes terminal receipt failures as receipt failures in the event and notification', async () => {
      const order = await createTestOrder({ items: [] });
      const job = await createTestPrintJob(order.id, {
        kind: PrintJobKind.RECEIPT,
        maxAttempts: 1,
      });
      const emitSpy = jest.spyOn(socketService, 'emitToLiveOrders');

      try {
        await request(app)
          .post(`/api/print-jobs/${job.id}/claim`)
          .set('X-Agent-Token', testAgentToken)
          .expect(200);
        await request(app)
          .post(`/api/print-jobs/${job.id}/ack`)
          .set('X-Agent-Token', testAgentToken)
          .send({ status: 'FAILED', error: 'Paper jam' })
          .expect(200);

        const updatedEvent = emitSpy.mock.calls
          .filter(([event, payload]) => event === 'printJob:updated' && payload.jobId === job.id)
          .pop();
        expect(updatedEvent?.[1]).toMatchObject({ orderId: order.id, kind: PrintJobKind.RECEIPT, status: PrintJobStatus.FAILED });
        const failures = await prisma.notification.findMany({ where: { relatedId: order.id, type: 'PRINTER_FAILURE' } });
        expect(failures).toHaveLength(1);
        expect(failures[0].message).toContain('receipt');
        expect(failures[0].message).not.toContain('kitchen ticket');
      } finally {
        emitSpy.mockRestore();
      }
    });
  });

  describe('Frontend ACK from two windows', () => {
    // Every open tab of the POS polls /print-jobs/frontend/pending, so two
    // windows can pick up the same queued job: the winner prints the ticket and
    // ACKs PRINTED while the loser — which could not claim the USB printer —
    // ACKs FAILED. That losing ACK must not un-print a ticket that is already
    // on paper; it would alert Owner/Manager and send the cashier to reprint.
    let printedJobId: string;
    let queuedJobId: string;
    const clientId = crypto.randomUUID();

    beforeAll(async () => {
      const item = await createTestMenuItem({ name: 'Pasta', price: 1800 });
      const waiter = await createTestUser(Role.WAITER);
      const order = await createTestOrder({
        items: [{
          menuItemId: item.id,
          name: item.name,
          unitPrice: item.price,
          quantity: 1
        }],
        waiterId: waiter.id,
      });

      const printed = await createTestPrintJob(order.id, {
        station: 'kitchen',
        transport: PrintTransport.USB,
      });
      printedJobId = printed.id;
      await request(app)
        .post(`/api/print-jobs/frontend/${printedJobId}/claim`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ clientId })
        .expect(200);
      await prisma.printJob.update({
        where: { id: printedJobId },
        data: { status: PrintJobStatus.PRINTED },
      });

      const queued = await createTestPrintJob(order.id, {
        station: 'kitchen',
        transport: PrintTransport.USB,
      });
      queuedJobId = queued.id;
      await request(app)
        .post(`/api/print-jobs/frontend/${queuedJobId}/claim`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ clientId })
        .expect(200);
    });

    it('should not flip an already printed ticket back to failed', async () => {
      const res = await request(app)
        .post(`/api/print-jobs/frontend/${printedJobId}/ack`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ clientId, status: 'PRINTED' })
        .expect(200);

      expect(res.body.idempotent).toBe(true);

      const job = await prisma.printJob.findUnique({ where: { id: printedJobId } });
      expect(job!.status).toBe(PrintJobStatus.PRINTED);
      expect(job!.lastError).toBeNull();
    });

    it('should still record a genuine failure of a queued ticket', async () => {
      await request(app)
        .post(`/api/print-jobs/frontend/${queuedJobId}/ack`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ clientId, status: 'FAILED', error: 'Printer is switched off' })
        .expect(200);

      const job = await prisma.printJob.findUnique({ where: { id: queuedJobId } });
      expect(job!.status).toBe(PrintJobStatus.FAILED);
      // Normalised into the same sentence an operator sees in the toast.
      expect(job!.lastError).toBe('The printer is switched off.');
    });

    it('rejects an ACK from a different tab', async () => {
      const job = await createTestPrintJob(null as any, { transport: PrintTransport.USB });
      const claimantClientId = crypto.randomUUID();
      await request(app)
        .post(`/api/print-jobs/frontend/${job.id}/claim`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ clientId: claimantClientId })
        .expect(200);
      await request(app)
        .post(`/api/print-jobs/frontend/${job.id}/ack`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ clientId: crypto.randomUUID(), status: 'PRINTED' })
        .expect(403);
    });
  });

  describe('Print job lease recovery and retry age', () => {
    it('keeps a retried two-hour-old job queued after a dispatcher tick', async () => {
      const order = await createTestOrder({ items: [] });
      const job = await createTestPrintJob(order.id, { transport: PrintTransport.USB, status: PrintJobStatus.FAILED });
      await prisma.printJob.update({ where: { id: job.id }, data: { createdAt: new Date(Date.now() - 2 * 60 * 60_000) } });

      await request(app).post(`/api/print-jobs/${job.id}/retry`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      await printDispatchService.tick();

      const retried = await prisma.printJob.findUnique({ where: { id: job.id } });
      expect(retried!.status).toBe(PrintJobStatus.QUEUED);
      expect(retried!.queuedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    });

    it('does not let stale recovery overwrite a successful concurrent ACK', async () => {
      const order = await createTestOrder({ items: [] });
      const job = await createTestPrintJob(order.id, { transport: PrintTransport.USB });
      const clientId = crypto.randomUUID();
      await request(app).post(`/api/print-jobs/frontend/${job.id}/claim`)
        .set('Authorization', `Bearer ${cashierToken}`).send({ clientId }).expect(200);
      await prisma.printJob.update({ where: { id: job.id }, data: { claimedAt: new Date(Date.now() - 6 * 60_000) } });
      const stale = await prisma.printJob.findUnique({ where: { id: job.id }, include: { claimedBy: true } });

      const [ack] = await Promise.all([
        request(app).post(`/api/print-jobs/frontend/${job.id}/ack`)
          .set('Authorization', `Bearer ${cashierToken}`).send({ clientId, status: 'PRINTED' }),
        printJobRecoveryService.recoverSingleJob(stale),
      ]);
      const finalJob = await prisma.printJob.findUnique({ where: { id: job.id } });
      expect(ack.status).toBe(200);
      expect(finalJob!.status).toBe(PrintJobStatus.PRINTED);
    });
  });

  describe('Order Reprint', () => {
    let testOrderId: string;

    beforeAll(async () => {
      const item = await createTestMenuItem({ name: 'Salad', price: 800 });
      const waiter = await createTestUser(Role.WAITER);
      const order = await createTestOrder({
        items: [{ 
          menuItemId: item.id,
          name: item.name,
          unitPrice: item.price,
          quantity: 1 
        }],
        waiterId: waiter.id,
      });
      testOrderId = order.id;

      // Complete original print job
      const originalJob = await createTestPrintJob(testOrderId, {
        station: 'kitchen',
        transport: PrintTransport.USB,
      });
      await prisma.printJob.update({
        where: { id: originalJob.id },
        data: { status: PrintJobStatus.PRINTED },
      });
    });

    it('should allow Owner to reprint an order', async () => {
      const beforeCount = await prisma.printJob.count({
        where: { orderId: testOrderId },
      });

      const res = await request(app)
        .post(`/api/print-jobs/reprint/${testOrderId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(201);

      expect(res.body.orderId).toBe(testOrderId);
      expect(res.body.status).toBe(PrintJobStatus.QUEUED);

      const afterCount = await prisma.printJob.count({
        where: { orderId: testOrderId },
      });

      expect(afterCount).toBe(beforeCount + 1);
    });

    it('should allow Cashier to reprint an order', async () => {
      await request(app)
        .post(`/api/print-jobs/reprint/${testOrderId}`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(201);
    });

    it('deduplicates another reprint request within ten seconds', async () => {
      const first = await request(app)
        .post(`/api/print-jobs/reprint/${testOrderId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(201);
      const second = await request(app)
        .post(`/api/print-jobs/reprint/${testOrderId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(201);
      expect(second.body.id).toBe(first.body.id);
      expect(second.body.deduplicated).toBe(true);
    });

    it('rejects cancelled-order reprints unless an owner or manager forces it', async () => {
      await prisma.order.update({ where: { id: testOrderId }, data: { status: OrderStatus.CANCELLED } });
      await request(app)
        .post(`/api/print-jobs/reprint/${testOrderId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(409);
      await request(app)
        .post(`/api/print-jobs/reprint/${testOrderId}`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ force: true })
        .expect(201);
    });

    it('should prevent Waiter from reprinting', async () => {
      await request(app)
        .post(`/api/print-jobs/reprint/${testOrderId}`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .expect(403);
    });

    it('should reject reprint for non-existent order', async () => {
      await request(app)
        .post('/api/print-jobs/reprint/000000000000000000000000')
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(404);
    });
  });

  describe('Print Agent Revocation', () => {
    it('should allow Owner to revoke an agent', async () => {
      const res = await request(app)
        .post(`/api/print-agents/${testAgentId}/revoke`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.body.isRevoked).toBe(true);
    });

    it('should reject requests from revoked agent', async () => {
      await request(app)
        .get('/api/print-jobs/pending')
        .set('X-Agent-Token', testAgentToken)
        .expect(401);
    });

    it('should prevent double revocation', async () => {
      await request(app)
        .post(`/api/print-agents/${testAgentId}/revoke`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(400);
    });
  });

  describe('Printer Configuration Security', () => {
    it('should validate IP address format', async () => {
      await request(app)
        .post('/api/settings/printers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          stations: [
            {
              station: 'kitchen',
              transport: 'NETWORK',
              ip: 'invalid-ip',
              port: 9100,
            },
          ],
        })
        .expect(400);
    });

    it('should require an IP address for network transport', async () => {
      await request(app)
        .post('/api/settings/printers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          stations: [
            {
              station: 'kitchen',
              transport: 'NETWORK',
            },
          ],
        })
        .expect(400);
    });

    it('should audit printer configuration changes', async () => {
      await request(app)
        .post('/api/settings/printers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          stations: [
            {
              station: 'kitchen',
              transport: 'NETWORK',
              ip: '192.168.1.100',
              port: 9100,
            },
          ],
        })
        .expect(200);

      const auditLogs = await prisma.auditLog.findMany({
        where: {
          actionType: 'PRINTER_CONFIG_UPDATE',
          actorId: ownerId,
        },
        orderBy: { timestamp: 'desc' },
        take: 1,
      });

      expect(auditLogs).toHaveLength(1);
    });

    it('makes the first printer the ticket printer when no station is sent', async () => {
      const res = await request(app)
        .post('/api/settings/printers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          stations: [
            { transport: 'NETWORK', ip: '192.168.1.50', port: 9100 },
            { transport: 'NETWORK', ip: '192.168.1.51', port: 9100 },
          ],
        })
        .expect(200);

      // The first printer leads the list and owns the `kitchen` routing key, so
      // kitchen tickets print without the owner ever choosing a station.
      expect(res.body.map((p: any) => p.station)).toEqual(['kitchen', 'printer-2']);
      expect(res.body[0].ip).toBe('192.168.1.50');

      const item = await createTestMenuItem({ name: 'Stationless Latte', price: 120 });
      const waiter = await createTestUser(Role.WAITER);
      const order = await createTestOrder({
        items: [{ menuItemId: item.id, name: item.name, unitPrice: item.price, quantity: 1 }],
        waiterId: waiter.id,
      });

      const reprint = await request(app)
        .post(`/api/print-jobs/reprint/${order.id}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(201);

      expect(reprint.body.station).toBe('kitchen');
      expect(reprint.body.printerProductId ?? null).toBeNull();
    });
  });

  describe('Idempotency and Concurrency', () => {
    it('should prevent two agents from claiming the same job', async () => {
      // Register two fresh kitchen agents. The agent registered at the top of the
      // suite is revoked by the revocation tests, so it cannot claim anything.
      const agentARes = await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Concurrency Agent A', station: 'kitchen' });

      const agentBRes = await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Concurrency Agent B', station: 'kitchen' });

      const agentAToken = agentARes.body.token;
      const agentBToken = agentBRes.body.token;

      // Create test order with print job
      const item = await createTestMenuItem({ name: 'Drink', price: 300 });
      const waiter = await createTestUser(Role.WAITER);
      const order = await createTestOrder({
        items: [{ 
          menuItemId: item.id,
          name: item.name,
          unitPrice: item.price,
          quantity: 1 
        }],
        waiterId: waiter.id,
      });

      const job = await createTestPrintJob(order.id, {
        station: 'kitchen',
        transport: PrintTransport.USB,
      });

      // Both agents try to claim simultaneously
      const [claim1, claim2] = await Promise.all([
        request(app)
          .post(`/api/print-jobs/${job.id}/claim`)
          .set('X-Agent-Token', agentAToken),
        request(app)
          .post(`/api/print-jobs/${job.id}/claim`)
          .set('X-Agent-Token', agentBToken),
      ]);

      // One should succeed, one should fail
      const statuses = [claim1.status, claim2.status].sort();
      expect(statuses).toEqual([200, 409]);
    });

    it('should prevent agent from ACKing another agents job', async () => {
      // Register third agent
      const agent3Res = await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Test Agent 3', station: 'kitchen' });

      const agent3Token = agent3Res.body.token;

      // Create and claim job with agent 2
      const agent2Res = await request(app)
        .post('/api/print-agents/register')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Test Agent ACK', station: 'kitchen' });

      const agent2Token = agent2Res.body.token;

      const item = await createTestMenuItem({ name: 'Soup', price: 400 });
      const waiter = await createTestUser(Role.WAITER);
      const order = await createTestOrder({
        items: [{ 
          menuItemId: item.id,
          name: item.name,
          unitPrice: item.price,
          quantity: 1 
        }],
        waiterId: waiter.id,
      });

      const job = await createTestPrintJob(order.id, {
        station: 'kitchen',
        transport: PrintTransport.USB,
      });

      // Agent 2 claims
      await request(app)
        .post(`/api/print-jobs/${job.id}/claim`)
        .set('X-Agent-Token', agent2Token)
        .expect(200);

      // Agent 3 tries to ACK
      await request(app)
        .post(`/api/print-jobs/${job.id}/ack`)
        .set('X-Agent-Token', agent3Token)
        .send({ status: 'PRINTED' })
        .expect(403);
    });
  });
});
