import { logger } from './logger';
import { LocalPrinter } from './types';
import { execFileSync } from 'child_process';

// Windows uses the native spooler binding. macOS/Linux use CUPS commands.
let printerModule: any = null;
const PRINTER_DISCOVERY_CACHE_MS = 10_000;
let printerDiscoveryCache: { discoveredAt: number; printers: LocalPrinter[] } | null = null;

if (process.platform === 'win32') {
  try {
    printerModule = require('printer');
    logger.info('Windows printer module loaded successfully');
  } catch (err) {
    logger.warn({ err }, 'Windows printer module is unavailable');
  }
}

/**
 * Discover printers installed in the local operating system's print queue.
 */
function discoverLocalPrintersNow(): LocalPrinter[] {
  try {
    if (process.platform === 'win32') {
      if (!printerModule) return [];
      const printers = printerModule.getPrinters();
      const mapped: LocalPrinter[] = printers.map((p: any) => ({
        name: p.name,
        description: p.description || p.name,
        status: p.status || 'UNKNOWN',
        isDefault: p.isDefault || false,
        deviceId: p.deviceID || p.name,
      }));
      logger.info({ count: mapped.length }, 'Discovered Windows printers');
      return mapped;
    }

    const output = execFileSync('lpstat', ['-p', '-d'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const defaultMatch = output.match(/system default destination:\s*(.+)/i);
    const defaultName = defaultMatch?.[1]?.trim();
    const mapped = output.split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^printer\s+(.+?)\s+is\s+(.+?)(?:\.|$)/i);
      if (!match) return [];
      return [{
        name: match[1].trim(),
        description: match[1].trim(),
        status: match[2].trim(),
        isDefault: match[1].trim() === defaultName,
        deviceId: match[1].trim(),
      }];
    });

    logger.info({ count: mapped.length }, 'Discovered CUPS printers');
    return mapped;
  } catch (err) {
      logger.error({ err }, 'Failed to discover local printers');
    return [];
  }
}

/** Cache OS discovery so each job does not spawn `lpstat` or query the spooler. */
export function discoverLocalPrinters(): LocalPrinter[] {
  const now = Date.now();
  if (printerDiscoveryCache && now - printerDiscoveryCache.discoveredAt < PRINTER_DISCOVERY_CACHE_MS) {
    return printerDiscoveryCache.printers;
  }
  const printers = discoverLocalPrintersNow();
  printerDiscoveryCache = { discoveredAt: now, printers };
  return printers;
}

/**
 * Get a specific printer by name
 */
export function getPrinterByName(printerName: string): LocalPrinter | null {
  const printers = discoverLocalPrinters();
  const found = printers.find(p => p.name === printerName);
  
  if (!found) {
    logger.warn({ printerName }, 'Printer not found in local printer queues');
  }
  
  return found || null;
}

/**
 * Check if a printer exists and is available
 */
export function isPrinterAvailable(printerName: string): boolean {
  const printer = getPrinterByName(printerName);
  
  if (!printer) {
    return false;
  }

  // Some printers report status, others don't
  // If no status info, assume available
  if (!printer.status || printer.status === 'UNKNOWN') {
    return true;
  }

  // Check for common error states
  const unavailableStates = ['OFFLINE', 'ERROR', 'PAUSED', 'PAPER_JAM', 'PAPER_OUT'];
  const isUnavailable = unavailableStates.some(state => 
    printer.status?.toUpperCase().includes(state)
  );

  return !isUnavailable;
}

export { printerModule };
