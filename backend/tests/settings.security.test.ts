import request from 'supertest';
import { Role } from '@prisma/client';
import { app } from '../src/app';
import { prisma } from '../src/services/prisma.service';
import { cleanDb, disconnectPrisma, seedTestUser } from './helpers';

describe('system settings API security', () => {
  let ownerToken: string;
  let managerToken: string;
  let cashierToken: string;
  let waiterToken: string;

  beforeAll(async () => {
    const owner = await seedTestUser({ role: Role.OWNER });
    const manager = await seedTestUser({ role: Role.MANAGER });
    const cashier = await seedTestUser({ role: Role.CASHIER });
    const waiter = await seedTestUser({ role: Role.WAITER });
    ownerToken = owner.accessToken;
    managerToken = manager.accessToken;
    cashierToken = cashier.accessToken;
    waiterToken = waiter.accessToken;
  });

  beforeEach(async () => {
    await prisma.systemSetting.deleteMany({});
  });

  afterAll(async () => {
    await cleanDb();
    await disconnectPrisma();
  });

  async function seedSettings() {
    await prisma.systemSetting.createMany({
      data: [
        { key: 'tableCount', value: '12' },
        { key: 'cashierOrderingEnabled', value: 'true' },
        { key: 'cashierMenuEditRestricted', value: 'false' },
        { key: 'receiptSettings', value: '{"businessEmail":"private@example.test"}' },
        { key: 'systemAdministrationEnabled', value: 'true' },
        { key: 'private.integrationToken', value: 'secret-value' },
      ],
    });
  }

  it.each([
    ['CASHIER', () => cashierToken],
    ['WAITER', () => waiterToken],
  ])('limits GET /system to non-sensitive settings for %s', async (_role, token) => {
    await seedSettings();

    const response = await request(app)
      .get('/api/settings/system')
      .set('Authorization', `Bearer ${token()}`)
      .expect(200);

    expect(response.body).toEqual({
      tableCount: '12',
      cashierOrderingEnabled: 'true',
      cashierMenuEditRestricted: 'false',
    });
  });

  it.each([
    ['OWNER', () => ownerToken],
    ['MANAGER', () => managerToken],
  ])('keeps full GET /system access for %s', async (_role, token) => {
    await seedSettings();

    const response = await request(app)
      .get('/api/settings/system')
      .set('Authorization', `Bearer ${token()}`)
      .expect(200);

    expect(response.body['private.integrationToken']).toBe('secret-value');
    expect(response.body.receiptSettings).toContain('private@example.test');
  });

  it('applies the non-sensitive key filter to individual reads too', async () => {
    await seedSettings();

    await request(app)
      .get('/api/settings/system/tableCount')
      .set('Authorization', `Bearer ${cashierToken}`)
      .expect(200)
      .expect(({ body }) => expect(body.value).toBe('12'));

    await request(app)
      .get('/api/settings/system/receiptSettings')
      .set('Authorization', `Bearer ${cashierToken}`)
      .expect(404);
  });

  it('rejects unknown setting keys instead of persisting arbitrary values', async () => {
    await request(app)
      .patch('/api/settings/system/private.integrationToken')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ value: 'attacker-controlled' })
      .expect(400);

    await expect(
      prisma.systemSetting.findUnique({ where: { key: 'private.integrationToken' } }),
    ).resolves.toBeNull();
  });

  it('rejects setting values above 20 KiB when encoded as UTF-8', async () => {
    const value = '€'.repeat(7_000); // 7 KB of characters, but 21 KB in UTF-8.

    await request(app)
      .patch('/api/settings/system/receiptSettings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ value })
      .expect(400);

    await expect(
      prisma.systemSetting.findUnique({ where: { key: 'receiptSettings' } }),
    ).resolves.toBeNull();
  });

  it('still allows known setting keys to be updated', async () => {
    const response = await request(app)
      .patch('/api/settings/system/onboardingCompleted')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ value: 'true' })
      .expect(200);

    expect(response.body).toMatchObject({ key: 'onboardingCompleted', value: 'true' });
  });
});
