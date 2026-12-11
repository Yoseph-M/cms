import { Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/auth.middleware';
import { clearFeatureFlagCache } from '../../middleware/feature.middleware';
import { prisma } from '../../services/prisma.service';
import { emitToLiveOrders } from '../../services/socket.service';
import { Role } from '@prisma/client';

const PATCHABLE_SYSTEM_SETTING_KEYS = new Set([
  'taxRate',
  'managerDashboardEnabled',
  'systemAdministrationEnabled',
  'cashierMenuEditRestricted',
  'ownerMenuEditEnabled',
  'managerMenuEditEnabled',
  'receiptSettings',
  'onboardingCompleted',
  'onboardingStep',
  'cashierOrderingEnabled',
  'tableCount',
  'ownerCanEditAttendance',
  'workOnSundays',
]);

// Cashiers and other non-management roles only need these operational values.
// Receipt details and feature-control flags can contain business/private data
// or expose administrative capabilities, so they stay manager-only.
const NON_MANAGEMENT_SYSTEM_SETTING_KEYS = [
  'cashierMenuEditRestricted',
  'cashierOrderingEnabled',
  'tableCount',
];

function canViewAllSystemSettings(req: AuthenticatedRequest): boolean {
  return req.user?.role === Role.OWNER || req.user?.role === Role.MANAGER;
}

export async function getAllSystemSettings(req: AuthenticatedRequest, res: Response) {
  const settings = await prisma.systemSetting.findMany(
    canViewAllSystemSettings(req)
      ? undefined
      : { where: { key: { in: NON_MANAGEMENT_SYSTEM_SETTING_KEYS } } },
  );
  
  const settingsMap = settings.reduce((acc, curr) => {
    acc[curr.key] = curr.value;
    return acc;
  }, {} as Record<string, string>);

  return res.json(settingsMap);
}

export async function getSystemSetting(req: AuthenticatedRequest, res: Response) {
  const { key } = req.params;

  if (!canViewAllSystemSettings(req) && !NON_MANAGEMENT_SYSTEM_SETTING_KEYS.includes(key)) {
    return res.status(404).json({ error: 'System setting not found.' });
  }

  const setting = await prisma.systemSetting.findUnique({ where: { key } });
  if (!setting) {
    return res.json({ key, value: null, updatedAt: new Date() });
  }

  return res.json({ key: setting.key, value: setting.value, updatedAt: setting.updatedAt });
}

export async function patchSystemSetting(req: AuthenticatedRequest, res: Response) {
  const { key } = req.params;
  const { value } = req.body;

  if (!PATCHABLE_SYSTEM_SETTING_KEYS.has(key)) {
    return res.status(400).json({ error: 'Unknown system setting.' });
  }

  const ownerOnlySettings = [
    'managerDashboardEnabled',
    'systemAdministrationEnabled',
  ];

  if (ownerOnlySettings.includes(key) && req.user?.role !== 'OWNER') {
    return res.status(403).json({ error: 'Only the OWNER can modify this setting.' });
  }

  const setting = await prisma.systemSetting.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });

  // Feature flags are cached in memory for 30s — refresh immediately so the
  // new value is enforced on the very next request.
  clearFeatureFlagCache();

  if (key === 'cashierMenuEditRestricted') {
    emitToLiveOrders('settings:menuEditChanged', { value: setting.value });
  }

  return res.json({ key: setting.key, value: setting.value, updatedAt: setting.updatedAt });
}
