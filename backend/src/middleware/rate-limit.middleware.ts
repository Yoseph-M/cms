import rateLimit from 'express-rate-limit';
import { Request, Response } from 'express';
import crypto from 'crypto';
import { config } from '../config';
import { verifyAccessToken } from '../utils/security';

/**
 * Use a stable authenticated identity when the request has one. The global
 * limiter runs before route authentication, so verify Bearer tokens here;
 * never trust an unverified JWT payload for a rate-limit key.
 */
export function rateLimitKeyForRequest(req: Request): string {
  const agentId = (req as any).agentId;
  if (typeof agentId === 'string' && agentId) return `agent:${agentId}`;

  const agentHeader = req.headers['x-agent-token'];
  const agentToken = typeof agentHeader === 'string' ? agentHeader : undefined;
  if (agentToken) {
    const tokenHash = crypto.createHash('sha256').update(agentToken).digest('hex');
    return `agent-token:${tokenHash}`;
  }

  const authenticatedUserId = (req as any).user?.userId;
  if (typeof authenticatedUserId === 'string' && authenticatedUserId) return `user:${authenticatedUserId}`;

  const authorization = req.headers.authorization;
  if (authorization?.startsWith('Bearer ')) {
    try {
      const { userId } = verifyAccessToken(authorization.slice('Bearer '.length));
      if (userId) return `user:${userId}`;
    } catch {
      // Invalid/expired tokens fall back to the network identity.
    }
  }

  return `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
}

/** These frequent polling routes use their own authenticated limiters. */
export function isPrintJobPollingRequest(req: Request): boolean {
  if (req.method !== 'GET') return false;
  const path = (req.originalUrl || req.url).split('?')[0].replace(/\/+$/, '');
  return path === '/api/print-jobs/pending' || path === '/api/print-jobs/frontend/pending';
}

/**
 * Rate limiter for agent registration to prevent abuse
 */
export const agentRegistrationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // Max 5 agent registrations per window in production. The test suite registers
  // several agents in one run, so it gets a larger budget instead of 429s.
  max: config.nodeEnv === 'test' ? 100 : 5,
  message: { error: 'Too many agent registrations. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyForRequest,
});

/**
 * Rate limiter for test print requests
 */
export const testPrintLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 10, // Max 10 test prints per minute
  message: { error: 'Too many test print requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyForRequest,
});

/**
 * Rate limiter for reprint requests
 */
export const reprintLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 20, // Max 20 reprints per 5 minutes per user
  message: { error: 'Too many reprint requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyForRequest,
});

/**
 * Rate limiter for print job retry requests
 */
export const retryPrintLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 30, // Max 30 retries per 5 minutes
  message: { error: 'Too many retry requests. Please wait before retrying.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyForRequest,
});

/**
 * Rate limiter for agent heartbeat (prevent DoS from compromised agents)
 */
export const agentHeartbeatLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 100, // Max 100 heartbeats per minute per agent (more than enough for 30s interval)
  message: { error: 'Heartbeat rate limit exceeded' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyForRequest,
});

/**
 * Agent and browser print clients poll frequently to avoid leaving tickets
 * queued. Authentication middleware runs first, so each agent/user gets its
 * own generous budget instead of sharing the global API request budget.
 */
export const agentPrintPollingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5_000,
  message: { error: 'Print agent polling limit exceeded. Please retry shortly.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyForRequest,
});

export const frontendPrintPollingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5_000,
  message: { error: 'Print polling limit exceeded. Please retry shortly.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyForRequest,
});
