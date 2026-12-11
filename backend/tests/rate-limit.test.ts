import { Request } from 'express';
import { Role } from '@prisma/client';
import crypto from 'crypto';
import { generateAccessToken } from '../src/utils/security';
import { isPrintJobPollingRequest, rateLimitKeyForRequest } from '../src/middleware/rate-limit.middleware';

function makeRequest(options: {
  method?: string;
  url?: string;
  ip?: string;
  headers?: Record<string, string>;
  user?: { userId: string };
  agentId?: string;
} = {}): Request {
  return {
    method: options.method ?? 'GET',
    url: options.url ?? '/api/health',
    originalUrl: options.url ?? '/api/health',
    ip: options.ip ?? '192.0.2.10',
    headers: options.headers ?? {},
    user: options.user,
    agentId: options.agentId,
    socket: { remoteAddress: options.ip ?? '192.0.2.10' },
  } as unknown as Request;
}

describe('API rate-limit identities', () => {
  it('keys an authenticated print agent by its registered agent ID', () => {
    const req = makeRequest({ agentId: 'agent-123', headers: { 'x-agent-token': 'agent-secret' } });
    expect(rateLimitKeyForRequest(req)).toBe('agent:agent-123');
  });

  it('hashes agent tokens before using them as a pre-authentication rate-limit key', () => {
    const token = 'agent-secret';
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const req = makeRequest({ headers: { 'x-agent-token': token } });
    expect(rateLimitKeyForRequest(req)).toBe(`agent-token:${tokenHash}`);
    expect(rateLimitKeyForRequest(req)).not.toContain(token);
  });

  it('keys a valid Bearer token by its verified user ID before route auth runs', () => {
    const userId = 'user-123';
    const token = generateAccessToken({ userId, role: Role.CASHIER, name: 'Cashier' });
    const req = makeRequest({ headers: { authorization: `Bearer ${token}` } });
    expect(rateLimitKeyForRequest(req)).toBe(`user:${userId}`);
  });

  it('uses the authenticated request user when route auth already ran', () => {
    const req = makeRequest({ user: { userId: 'user-456' } });
    expect(rateLimitKeyForRequest(req)).toBe('user:user-456');
  });

  it('falls back to the client IP for unauthenticated or invalid credentials', () => {
    expect(rateLimitKeyForRequest(makeRequest({ ip: '198.51.100.12' }))).toBe('ip:198.51.100.12');
    expect(rateLimitKeyForRequest(makeRequest({
      ip: '198.51.100.13',
      headers: { authorization: 'Bearer invalid' },
    }))).toBe('ip:198.51.100.13');
  });
});

describe('global print-poll limiter exemption', () => {
  it.each([
    '/api/print-jobs/pending',
    '/api/print-jobs/pending?limit=20',
    '/api/print-jobs/frontend/pending',
    '/api/print-jobs/frontend/pending/',
  ])('recognizes high-frequency GET %s polling', (url) => {
    expect(isPrintJobPollingRequest(makeRequest({ method: 'GET', url }))).toBe(true);
  });

  it.each([
    { method: 'POST', url: '/api/print-jobs/pending' },
    { method: 'GET', url: '/api/print-jobs/frontend/job-123/payload' },
    { method: 'GET', url: '/api/print-jobs/reprint/abc' },
  ])('keeps non-polling request $method $url under the global limiter', ({ method, url }) => {
    expect(isPrintJobPollingRequest(makeRequest({ method, url }))).toBe(false);
  });
});
