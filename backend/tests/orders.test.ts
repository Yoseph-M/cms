/**
 * Orders & Concurrency Integration Tests — Phase 3, §2.1
 *
 * Covers:
 *  - ESC/POS Printing Engine byte generation (preserved from Phase 2)
 *  - Order state machine property-based sweep (every from→to pair)
 *  - Concurrent double-payment (Promise.all, assert one 200 / one 409)
 *  - Idempotent order creation (POST same clientOrderId twice)
 */
import request from 'supertest';
import { OrderStatus } from '@prisma/client';
import { getTestApp, getPrisma, seedTestUser, cleanDb, disconnectPrisma } from './helpers';
import { canTransition } from '../src/utils/orderStateMachine';
import { buildEscPosKitchenTicket } from '../src/services/printer.service';
import crypto from 'crypto';

const uuid = () => crypto.randomUUID();

const app = getTestApp();

beforeEach(async () => {
  await cleanDb();
});

afterAll(async () => {
  await disconnectPrisma();
});

// ---------------------------------------------------------------------------
// ESC/POS Printing Engine
// ---------------------------------------------------------------------------
describe('Order & ESC/POS Printing Engine', () => {
  it('should generate valid ESC/POS byte buffer for kitchen ticket', () => {
    const mockOrder = {
      clientOrderId: '123e4567-e89b-12d3-a456-426614174000',
      tableNumber: '12',
      waiterName: 'David Waiter',
      createdAt: new Date(),
      items: [
        { name: 'Wagyu Gourmet Burger', quantity: 2, notes: 'No onions' },
        { name: 'Artisanal Iced Matcha', quantity: 1 },
      ],
    };

    const buffer = buildEscPosKitchenTicket(mockOrder);
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(50);
    // ESC @ initialize command: 0x1B, 0x40
    expect(buffer[0]).toBe(0x1b);
    expect(buffer[1]).toBe(0x40);
  });

  it('caps a directly built ticket with an oversized note at 64 KB and 200 lines', () => {
    const buffer = buildEscPosKitchenTicket({
      clientOrderId: uuid(),
      tableNumber: '12',
      createdAt: new Date(),
      items: [{ name: 'Burger', quantity: 1, notes: 'x'.repeat(1_000_000) }],
    });

    expect(buffer.length).toBeLessThanOrEqual(64 * 1024);
    expect(buffer.toString('ascii').match(/\n/g)?.length ?? 0).toBeLessThanOrEqual(200);
    expect(buffer.toString('ascii')).toContain('... (truncated)');
  });
});

describe('Bound order inputs', () => {
  it('snapshots the menu item Amharic name with the sale-time order item', async () => {
    const p = getPrisma();
    const waiter = await seedTestUser({ role: 'WAITER' as any });
    const menuItem = await p.menuItem.create({
      data: {
        name: 'Doro Wat',
        nameAmharic: 'ዶሮ ወጥ',
        category: 'FOOD',
        price: 250,
        isAvailable: true,
      },
    });

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${waiter.accessToken}`)
      .send({
        clientOrderId: uuid(),
        tableNumber: '12',
        items: [{ menuItemId: menuItem.id, quantity: 1 }],
      })
      .expect(201);

    expect(response.body.order.items[0]).toMatchObject({
      name: 'Doro Wat',
      nameAmharic: 'ዶሮ ወጥ',
    });
    const persisted = await p.order.findUnique({ where: { id: response.body.order.id } });
    expect(persisted?.items[0].nameAmharic).toBe('ዶሮ ወጥ');
  });

  it('accepts 100 items and rejects 101, malformed ids, oversized notes, tables, and quantities', async () => {
    const p = getPrisma();
    const waiter = await seedTestUser({ role: 'WAITER' as any, email: 'bounded-waiter@pos.com' });
    const menuItem = await p.menuItem.create({
      data: { name: 'Bounded Burger', category: 'FOOD', price: 1200, isAvailable: true },
    });
    const submit = (body: Record<string, unknown>) => request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${waiter.accessToken}`)
      .send({ clientOrderId: uuid(), tableNumber: 'Table 1', ...body });

    await submit({ items: Array.from({ length: 101 }, () => ({ menuItemId: menuItem.id, quantity: 1 })) }).expect(400);
    await submit({ items: [{ menuItemId: 'not-an-object-id', quantity: 1 }] }).expect(400);
    await submit({ items: [{ menuItemId: menuItem.id, quantity: 100 }] }).expect(400);
    await submit({ items: [{ menuItemId: menuItem.id, quantity: 1, notes: 'x'.repeat(201) }] }).expect(400);
    await submit({ tableNumber: 'T'.repeat(21), items: [{ menuItemId: menuItem.id, quantity: 1 }] }).expect(400);

    const accepted = await submit({
      items: Array.from({ length: 100 }, () => ({ menuItemId: menuItem.id, quantity: 1 })),
    }).expect(201);
    expect(accepted.body.order.items).toHaveLength(100);
  });

  it('rejects malformed order route IDs before Prisma sees them', async () => {
    const waiter = await seedTestUser({ role: 'WAITER' as any, email: 'bad-order-id-waiter@pos.com' });
    await request(app)
      .get('/api/orders/not-an-object-id')
      .set('Authorization', `Bearer ${waiter.accessToken}`)
      .expect(400);
  });

  it('limits ordinary JSON to 256 KB while allowing large restore and image requests', async () => {
    const largeBody = JSON.stringify({ filler: 'x'.repeat(300 * 1024) });
    const asJson = (path: string) => request(app)
      .post(path)
      .set('Content-Type', 'application/json')
      .send(largeBody);

    await asJson('/api/orders').expect(413);
    // These requests reach their route authentication middleware, proving the
    // scoped 10 MB parser accepted the body without writing any records.
    await asJson('/api/menu').expect(401);
    await asJson('/api/backup/restore').expect(401);
  });
});

// ---------------------------------------------------------------------------
// Order state machine — property-based sweep
// ---------------------------------------------------------------------------
describe('Order state machine (property-based sweep)', () => {
  const allStatuses = Object.values(OrderStatus);

  // Authoritative transition map
  const validTransitions: Record<OrderStatus, OrderStatus[]> = {
    [OrderStatus.SUBMITTED]: [OrderStatus.IN_KITCHEN, OrderStatus.CANCELLED, OrderStatus.PAID],
    [OrderStatus.IN_KITCHEN]: [OrderStatus.SERVED, OrderStatus.CANCELLED, OrderStatus.PAID],
    [OrderStatus.SERVED]: [OrderStatus.PAID, OrderStatus.CANCELLED],
    // PAID → CANCELLED only with settlementStatus === 'SETTLED' (refund path);
    // the no-arg sweep asserts the default (unsettled) answer: false.
    [OrderStatus.PAID]: [],
    [OrderStatus.CANCELLED]: [],
  };

  // Iterate every (from, to) pair
  for (const from of allStatuses) {
    for (const to of allStatuses) {
      const expected = validTransitions[from as OrderStatus].includes(to as OrderStatus);
      it(`canTransition(${from}, ${to}) should be ${expected}`, () => {
        expect(canTransition(from, to)).toBe(expected);
      });
    }
  }

  it('self-transitions are always false', () => {
    for (const status of allStatuses) {
      expect(canTransition(status, status)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Concurrent double-payment
// ---------------------------------------------------------------------------
describe('Concurrent double-payment (§2.1)', () => {
  it('fires two simultaneous payOrder requests; exactly one wins', async () => {
    const p = getPrisma();

    // Create a waiter and cashier
    const waiter = await seedTestUser({ role: 'WAITER' as any, email: 'pay-waiter@pos.com' });
    const cashier1 = await seedTestUser({ role: 'CASHIER' as any, email: 'pay-cashier1@pos.com' });
    const cashier2 = await seedTestUser({ role: 'CASHIER' as any, email: 'pay-cashier2@pos.com' });

    // Seed a menu item
    const menuItem = await p.menuItem.create({
      data: { name: 'Test Burger', category: 'FOOD', price: 1500, isAvailable: true }, // 15.00 in minor units
    });

    // Create an order in SERVED status (eligible for payment)
    const clientOrderId = uuid();
    const order = await p.order.create({
      data: {
        clientOrderId,
        tableNumber: 'T5',
        waiterId: waiter.id,
        items: [{ menuItemId: menuItem.id, name: menuItem.name, unitPrice: menuItem.price, quantity: 2, notes: '' }],
        totalAmount: menuItem.price * 2, // Minor units (price already in minor units)
        status: OrderStatus.SERVED,
      },
    });

    // Fire two concurrent settlement requests
    const [res1, res2] = await Promise.all([
      request(app)
        .post(`/api/orders/${order.id}/settlements`)
        .set('Authorization', `Bearer ${cashier1.accessToken}`)
        .send({ amountMinor: order.totalAmount, method: 'CASH', note: 'Test settlement 1' }),
      request(app)
        .post(`/api/orders/${order.id}/settlements`)
        .set('Authorization', `Bearer ${cashier2.accessToken}`)
        .send({ amountMinor: order.totalAmount, method: 'CARD', note: 'Test settlement 2' }),
    ]);

    const statuses = [res1.status, res2.status].sort();

    // Exactly one 201 (created) and one 409 (conflict)
    expect(statuses).toEqual([201, 409]);

    // Verify final DB state — only the winner's settlement persists
    const finalOrder = await p.order.findUnique({ 
      where: { id: order.id },
      include: { settlements: true },
    });
    expect(finalOrder).not.toBeNull();
    expect(finalOrder!.settlementStatus).toBe('SETTLED');
    expect(finalOrder!.settlements.length).toBe(1);

    // The settlement recordedBy should match the winner
    const winner = res1.status === 201 ? cashier1 : cashier2;
    expect(finalOrder!.settlements[0].recordedById).toBe(winner.id);

    // Settlement method should match the winner
    const expectedMethod = res1.status === 201 ? 'CASH' : 'CARD';
    expect(finalOrder!.settlements[0].method).toBe(expectedMethod);
  });
});

// ---------------------------------------------------------------------------
// Idempotent order creation
// ---------------------------------------------------------------------------
describe('Idempotent order creation (§2.1)', () => {
  it('POSTing the same clientOrderId twice creates only one document', async () => {
    const p = getPrisma();
    const waiter = await seedTestUser({ role: 'WAITER' as any, email: 'idem-waiter@pos.com' });

    const menuItem = await p.menuItem.create({
      data: { name: 'Idempotent Burger', category: 'FOOD', price: 1200, isAvailable: true }, // 12.00 in minor units
    });

    const clientOrderId = uuid();
    const body = {
      clientOrderId,
      tableNumber: 'T3',
      items: [{ menuItemId: menuItem.id, name: menuItem.name, unitPrice: menuItem.price, quantity: 1 }],
    };

    // First submission
    const res1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${waiter.accessToken}`)
      .send(body);
    expect(res1.status).toBe(201);
    expect(res1.body.isNew).toBe(true);

    // Second submission (same clientOrderId — simulating Background Sync retry)
    const res2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${waiter.accessToken}`)
      .send(body);
    expect(res2.status).toBe(200);
    expect(res2.body.isNew).toBe(false);

    // Only one document in DB
    const orders = await p.order.findMany({ where: { clientOrderId } });
    expect(orders).toHaveLength(1);
  });
});
