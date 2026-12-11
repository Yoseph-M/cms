import { Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/auth.middleware';
import {
  buildEscPosTestSlip,
  getPrinterRegistry,
  invalidatePrinterCache,
  sendToNetworkPrinter,
} from '../../services/printer.service';
import { getReceiptSettings } from '../../services/receipt-settings.service';
import { prisma } from '../../services/prisma.service';
import { PrintJobStatus, Role } from '@prisma/client';
import { emitToLiveOrders } from '../../services/socket.service';

import { recordAudit } from '../../services/audit.service';
import { logger } from '../../utils/logger';

export async function getPrinters(req: AuthenticatedRequest, res: Response) {
  const printers = await getPrinterRegistry();
  return res.json(printers);
}

interface IncomingStation {
  station?: unknown;
  transport?: string;
  deviceName?: string | null;
  macAddress?: string | null;
  hardwareMac?: string | null;
  vendorId?: string | null;
  productId?: string | null;
  ip?: string | null;
  port?: number | null;
}

const MAC_ADDRESS = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/;
// Web Bluetooth never exposes a device's MAC address, so "Scan for Bluetooth
// printers" stores the browser's opaque per-origin device id (a base64-ish
// token) instead. Accept that too — requiring a MAC made every scanned printer
// unsavable, because the scan can't produce one.
const WEB_BLUETOOTH_DEVICE_ID = /^[A-Za-z0-9+/_=-]{4,64}$/;

function isUsableBluetoothIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return MAC_ADDRESS.test(trimmed) || WEB_BLUETOOTH_DEVICE_ID.test(trimmed);
}

/**
 * Normalises the optional label MAC to AA:BB:CC:DD:EE:FF.
 *
 * Returns null when nothing was supplied (most printers have no label MAC, and
 * older clients never send the field at all), and `undefined` only when the
 * value is present but malformed — the caller turns that into a 400.
 */
function normaliseHardwareMac(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return MAC_ADDRESS.test(trimmed) ? trimmed.replace(/-/g, ':').toUpperCase() : undefined;
}

export async function updatePrinters(req: AuthenticatedRequest, res: Response) {
  const { stations } = req.body;
  const userId = req.user!.userId;

  if (!Array.isArray(stations)) {
    return res.status(400).json({ error: 'Expected stations array.' });
  }

  // Printers are plain devices in the UI — nobody picks a "station" any more.
  // Position gives the routing key: the first printer in the list is the ticket
  // printer (`kitchen`), the rest get a positional key. An explicitly supplied
  // station name from an older client is kept when it is still free.
  const usedStations = new Set<string>();
  const normalized = (stations as IncomingStation[]).map((s, index) => {
    const requested = typeof s.station === 'string' ? s.station.trim() : '';
    const fallback = index === 0 ? 'kitchen' : `printer-${index + 1}`;
    let station = requested && !usedStations.has(requested) ? requested : fallback;
    while (usedStations.has(station)) station = `${station}-${index + 1}`;
    usedStations.add(station);
    return { ...s, station };
  });

  // Validate station data
  for (const s of normalized) {
    if (s.transport === 'BLUETOOTH') {
      if (!s.deviceName?.trim()) {
        return res.status(400).json({
          error: 'Bluetooth transport requires the printer queue name from the print-agent computer.',
        });
      }
    }
    // The label MAC is optional, but a malformed one is rejected rather than
    // stored: it is what the owner reads off the printer to identify it.
    if (normaliseHardwareMac(s.hardwareMac) === undefined) {
      return res.status(400).json({
        error: `Invalid MAC address: ${String(s.hardwareMac)} — expected AA:BB:CC:DD:EE:FF`,
      });
    }

    if (s.transport === 'USB') {
      if (!s.deviceName?.trim()) {
        return res.status(400).json({ error: 'USB transport requires the printer queue name from the print-agent computer.' });
      }
    } else if (s.transport === 'NETWORK') {
      if (!s.ip || typeof s.ip !== 'string') {
        return res.status(400).json({ error: 'NETWORK transport requires the printer IP address' });
      }
      const ipv4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
      if (!ipv4.test(s.ip)) {
        return res.status(400).json({ error: `Invalid printer IP address: ${s.ip}` });
      }
      if (s.port !== undefined && s.port !== null && (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535)) {
        return res.status(400).json({ error: `Invalid printer port: ${s.port}` });
      }
    }
  }

  const existingPrinters = await prisma.printerStation.findMany();
  if (req.user!.role === Role.CASHIER) {
    const nextByStation = new Map(normalized.map((station) => [station.station, station]));
    const previousByStation = new Map(existingPrinters.map((station) => [station.station, station]));
    const changesNetwork = [...new Set([...previousByStation.keys(), ...nextByStation.keys()])].some((station) => {
      const before = previousByStation.get(station);
      const after = nextByStation.get(station);
      return before?.transport === 'NETWORK' || after?.transport === 'NETWORK'
        ? before?.transport !== after?.transport || before?.ip !== (after?.ip ?? null) || before?.port !== (after?.port ?? null)
        : false;
    });
    if (changesNetwork) {
      return res.status(403).json({ error: 'Only an owner or manager can change network printer settings.' });
    }
  }

  await prisma.$transaction([
    prisma.printerStation.deleteMany(),
    ...normalized.map((s) =>
      prisma.printerStation.create({
        data: {
          station: s.station,
          transport: (s.transport as any) ?? 'BLUETOOTH',
          deviceName: s.deviceName ?? null,
          macAddress: s.macAddress ?? null,
          hardwareMac: normaliseHardwareMac(s.hardwareMac) ?? null,
          vendorId: s.vendorId ?? null,
          productId: s.productId ?? null,
          ip: s.ip ?? null,
          port: s.port ?? null,
        },
      })
    ),
  ]);

  // Audit printer configuration change
  await recordAudit({
    actorId: userId,
    actionType: 'PRINTER_CONFIG_UPDATE',
    targetType: 'PrinterStation',
    details: {
      before: existingPrinters.map(({ station, transport, ip, port }) => ({ station, transport, ip, port })),
      after: normalized.map(({ station, transport, ip, port }) => ({ station, transport, ip, port })),
    },
  });

  logger.info({ userId, stationCount: normalized.length }, 'Printer configuration updated');

  invalidatePrinterCache();
  const updated = await getPrinterRegistry();
  return res.json(updated);
}

export async function updatePrinter(req: AuthenticatedRequest, res: Response) {
  const { id } = req.params;
  const updates = req.body;
  const userId = req.user!.userId;

  // Validate updates
  if (updates.transport === 'BLUETOOTH' && updates.macAddress && !isUsableBluetoothIdentifier(updates.macAddress)) {
    return res.status(400).json({ error: `Invalid Bluetooth printer id: ${updates.macAddress}` });
  }
  const hardwareMac = normaliseHardwareMac(updates.hardwareMac);
  if (hardwareMac === undefined) {
    return res.status(400).json({
      error: `Invalid MAC address: ${String(updates.hardwareMac)} — expected AA:BB:CC:DD:EE:FF`,
    });
  }


  const existing = await prisma.printerStation.findFirst({
    where: { OR: [{ id }, { station: id }] },
  });
  if (!existing) return res.status(404).json({ error: 'Printer not found.' });

  const nextTransport = updates.transport ?? existing.transport;
  const nextIp = updates.ip !== undefined ? updates.ip : existing.ip;
  const nextPort = updates.port !== undefined ? updates.port : existing.port;
  const changesNetwork = existing.transport === 'NETWORK' || nextTransport === 'NETWORK'
    ? existing.transport !== nextTransport || existing.ip !== nextIp || existing.port !== nextPort
    : false;
  if (req.user!.role === Role.CASHIER && changesNetwork) {
    return res.status(403).json({ error: 'Only an owner or manager can change network printer settings.' });
  }

  const updated = await prisma.printerStation.update({
    where: { id: existing.id },
    data: {
      ...(updates.deviceName !== undefined && { deviceName: updates.deviceName }),
      ...(updates.macAddress !== undefined && { macAddress: updates.macAddress }),
      ...(updates.hardwareMac !== undefined && { hardwareMac }),
      ...(updates.vendorId !== undefined && { vendorId: updates.vendorId }),
      ...(updates.productId !== undefined && { productId: updates.productId }),
      ...(updates.station !== undefined && { station: updates.station }),
      ...(updates.transport !== undefined && { transport: updates.transport }),
      ...(updates.ip !== undefined && { ip: updates.ip }),
      ...(updates.port !== undefined && { port: updates.port }),
    },
  });

  // Audit printer update
  await recordAudit({
    actorId: userId,
    actionType: 'PRINTER_UPDATE',
    targetType: 'PrinterStation',
    targetId: existing.id,
    details: {
      before: { station: existing.station, transport: existing.transport, ip: existing.ip, port: existing.port },
      after: { station: updated.station, transport: updated.transport, ip: updated.ip, port: updated.port },
    },
  });

  logger.info({ userId, printerId: existing.id, station: updated.station }, 'Printer updated');

  invalidatePrinterCache();
  return res.json({
    id: updated.id,
    station: updated.station,
    transport: updated.transport,
    deviceName: updated.deviceName,
    macAddress: updated.macAddress,
    hardwareMac: updated.hardwareMac,
    vendorId: updated.vendorId,
    productId: updated.productId,
    ip: updated.ip,
    port: updated.port,
  });
}

export async function deletePrinter(req: AuthenticatedRequest, res: Response) {
  const { id } = req.params;

  const existing = await prisma.printerStation.findFirst({
    where: { OR: [{ id }, { station: id }] },
  });
  if (!existing) return res.status(404).json({ error: 'Printer not found.' });

  await prisma.printerStation.delete({ where: { id: existing.id } });
  invalidatePrinterCache();
  return res.status(204).send();
}

export async function testPrint(req: AuthenticatedRequest, res: Response) {
  const { id } = req.params;
  const userId = req.user!.userId;

  const printers = await getPrinterRegistry();
  const printer = printers.find((p) => p.station === id || p.id === id);

  if (!printer) return res.status(404).json({ error: 'Printer not found.' });

  // Audit test print
  await recordAudit({
    actorId: userId,
    actionType: 'PRINTER_TEST',
    targetType: 'PrinterStation',
    targetId: printer.id,
    details: { station: printer.station, transport: printer.transport },
  });

  logger.info({ userId, station: printer.station, transport: printer.transport }, 'Test print requested');

  // The test slip uses the saved layout, so the owner can confirm the paper
  // size, business header and footer on real paper before an order depends on it.
  const buffer = buildEscPosTestSlip(printer.transport, (await getReceiptSettings()).kitchenTicket);

  if (printer.transport === 'NETWORK') {
    if (!printer.ip) {
      return res.status(400).json({ error: 'This network printer has no IP address configured.' });
    }
    try {
      await sendToNetworkPrinter(printer.ip, printer.port, buffer);
      return res.json({ message: `Test ticket sent to ${printer.ip}.` });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger.warn({ userId, station: printer.station, detail }, 'Network test print failed');
      return res.status(502).json({
        error: `Could not reach the printer at ${printer.ip}. Check that it is switched on and on the same network.`,
      });
    }
  }

  if (printer.transport === 'BLUETOOTH' || printer.transport === 'USB') {
    const job = await prisma.printJob.create({
      data: {
        station: printer.station,
        transport: printer.transport,
        kind: 'TEST',
        printerMacAddress: printer.macAddress,
        printerVendorId: printer.vendorId,
        printerProductId: printer.productId,
        payloadBase64: buffer.toString('base64'),
        status: PrintJobStatus.QUEUED,
        queuedAt: new Date(),
      },
    });
    emitToLiveOrders('printJob:queued', { printJobId: job.id, station: printer.station });
    return res.json({ message: 'Test ticket queued for the local print agent.', printJobId: job.id });
  }

  return res.status(400).json({ error: 'Unsupported transport.' });
}
