import request from 'supertest';
import { PrintTransport, Role } from '@prisma/client';
import { app } from '../src/app';
import { prisma } from '../src/services/prisma.service';
import * as printerService from '../src/services/printer.service';
import { cleanDb, disconnectPrisma, seedTestUser } from './helpers';

describe('Printer configuration validation and access control', () => {
  let ownerToken: string;
  let managerToken: string;
  let cashierToken: string;

  beforeAll(async () => {
    const [owner, manager, cashier] = await Promise.all([
      seedTestUser({ role: Role.OWNER }),
      seedTestUser({ role: Role.MANAGER }),
      seedTestUser({ role: Role.CASHIER }),
    ]);
    ownerToken = owner.accessToken;
    managerToken = manager.accessToken;
    cashierToken = cashier.accessToken;
  });

  beforeEach(async () => {
    await prisma.printerStation.deleteMany({});
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await cleanDb();
    await disconnectPrisma();
  });

  const stations = (ip: string, port = 9100, extra: Record<string, unknown> = {}) => ({
    stations: [{ station: 'kitchen', transport: PrintTransport.NETWORK, ip, port, ...extra }],
  });

  it.each(['127.0.0.1', '169.254.169.254', '8.8.8.8', 'printer.local'])('rejects unsafe printer address %s', async (ip) => {
    await request(app)
      .post('/api/settings/printers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(stations(ip))
      .expect(400);

    const existing = await request(app)
      .post('/api/settings/printers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(stations('192.168.1.50'))
      .expect(200);
    await request(app)
      .patch(`/api/settings/printers/${existing.body[0].id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ ip })
      .expect(400);
  });

  it('rejects ports outside the configured allowlist', async () => {
    await request(app)
      .post('/api/settings/printers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(stations('192.168.1.50', 6379))
      .expect(400);
  });

  it('rejects unknown configuration keys', async () => {
    await request(app)
      .post('/api/settings/printers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(stations('192.168.1.50', 9100, { unexpected: true }))
      .expect(400);
  });

  it('prevents cashiers from changing network addresses', async () => {
    const created = await request(app)
      .post('/api/settings/printers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(stations('192.168.1.50'))
      .expect(200);

    await request(app)
      .patch(`/api/settings/printers/${created.body[0].id}`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ ip: '192.168.1.51' })
      .expect(403);
  });

  it('allows a manager to configure a private network printer on the approved port', async () => {
    const response = await request(app)
      .post('/api/settings/printers')
      .set('Authorization', `Bearer ${managerToken}`)
      .send(stations('192.168.1.50'))
      .expect(200);
    expect(response.body[0]).toMatchObject({ ip: '192.168.1.50', port: 9100 });
  });

  it('does not return raw socket errors from test-print', async () => {
    const created = await request(app)
      .post('/api/settings/printers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(stations('192.168.1.50'))
      .expect(200);
    jest.spyOn(printerService, 'sendToNetworkPrinter').mockRejectedValueOnce(new Error('ECONNREFUSED 192.168.1.50:9100'));

    const response = await request(app)
      .post(`/api/settings/printers/${created.body[0].id}/test-print`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(502);
    expect(JSON.stringify(response.body)).not.toContain('ECONNREFUSED');
  });
});
