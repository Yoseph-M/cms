import { Router } from 'express';
import { requireAgentAuth, requireAuth } from '../../middleware/auth.middleware';
import { requireRole } from '../../middleware/role.middleware';
import { Role } from '@prisma/client';
import { claimPrintJob, ackPrintJob, getPendingJobs, retryPrintJob, reprintOrder, getFrontendPendingJobs, claimFrontendPrintJob, getFrontendPrintPayload, ackFrontendPrintJob } from './print-jobs.controller';
import { agentPrintPollingLimiter, frontendPrintPollingLimiter, reprintLimiter, retryPrintLimiter } from '../../middleware/rate-limit.middleware';
import { validateMongoObjectIdParam } from '../../middleware/validate.middleware';

const router = Router();

router.param('jobId', validateMongoObjectIdParam);
router.param('orderId', validateMongoObjectIdParam);

// Frontend endpoints for WebUSB/WebBluetooth
router.get('/frontend/pending', requireAuth, requireRole([Role.OWNER, Role.MANAGER, Role.CASHIER]), frontendPrintPollingLimiter, getFrontendPendingJobs);
router.post('/frontend/:jobId/claim', requireAuth, requireRole([Role.OWNER, Role.MANAGER, Role.CASHIER]), claimFrontendPrintJob);
router.get('/frontend/:jobId/payload', requireAuth, requireRole([Role.OWNER, Role.MANAGER, Role.CASHIER]), getFrontendPrintPayload);
router.post('/frontend/:jobId/ack', requireAuth, requireRole([Role.OWNER, Role.MANAGER, Role.CASHIER]), ackFrontendPrintJob);

// Agent endpoints
router.get('/pending', requireAgentAuth, agentPrintPollingLimiter, getPendingJobs);
router.post('/:jobId/claim', requireAgentAuth, claimPrintJob);
router.post('/:jobId/ack', requireAgentAuth, ackPrintJob);

// Owner/Manager endpoints
router.post('/:jobId/retry', requireAuth, requireRole([Role.OWNER, Role.MANAGER]), retryPrintLimiter, retryPrintJob);
router.post('/reprint/:orderId', requireAuth, requireRole([Role.OWNER, Role.MANAGER, Role.CASHIER]), reprintLimiter, reprintOrder);

export default router;
