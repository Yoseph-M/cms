import net from 'net';
import { logger } from '../utils/logger';
import { isAllowedPrinterAddress, isAllowedPrinterPort } from '../modules/schemas';
import { emitToLiveOrders } from './socket.service';
import { createNotification } from './notification.service';
import { prisma } from './prisma.service';
import { getCached, setCache, invalidateCache } from './cache.service';
import {
  DEFAULT_PRINT_LAYOUT_SETTINGS,
  getReceiptSettings,
  type PrintLayoutSettings,
} from './receipt-settings.service';
import { PrismaClient, PrintJobKind, PrintJobStatus, PrintTransport } from '@prisma/client';
import {
  containsNonAscii,
  renderEscPosRasterLine,
  sanitizePrintText,
  wrapRasterText,
} from './printer-rasterizer';

export interface PrinterStation {
  id?: string;
  /**
   * Internal routing key. Owners no longer pick a station when adding a printer
   * (see `resolveKitchenPrinter`), but an explicit `kitchen` station from older
   * configurations is still honoured.
   */
  station: string;
  transport: PrintTransport;
  deviceName?: string | null;
  macAddress: string | null;
  /** MAC printed on the device label; display-only, never used for printing. */
  hardwareMac?: string | null;
  vendorId: string | null;
  productId: string | null;
  ip: string | null;
  port: number | null;
}

const PRINTER_CACHE_KEY = 'printers:all';
const PRINTER_CACHE_TTL_MS = 60_000;

const failedPrinters = new Set<string>();

/**
 * The printer that receives kitchen tickets.
 *
 * Printers are plain devices in the UI now — there is no station picker — so the
 * first configured printer is the ticket printer. A stored `kitchen` station
 * (from an older setup) still wins.
 */
export function resolveKitchenPrinter(printers: PrinterStation[]): PrinterStation | undefined {
  return printers.find((p) => p.station === 'kitchen') ?? printers[0];
}

async function loadPrintersFromDb(): Promise<PrinterStation[]> {
  const cached = getCached<PrinterStation[]>(PRINTER_CACHE_KEY);
  if (cached) return cached;

  // Oldest first, so the owner's first printer stays the ticket printer and the
  // first card on screen is always the one that prints.
  const rows = await prisma.printerStation.findMany({ orderBy: { createdAt: 'asc' } });
  const mapped = rows.map((r) => ({
    id: r.id,
    station: r.station,
    transport: r.transport,
    deviceName: r.deviceName ?? null,
    macAddress: r.macAddress,
    hardwareMac: r.hardwareMac ?? null,
    vendorId: r.vendorId,
    productId: r.productId,
    ip: r.ip ?? null,
    port: r.port ?? null,
  }));

  // The ticket printer leads, whatever its creation order (records written in
  // one transaction can share a millisecond). Sort is stable, so the rest keep
  // the oldest-first order.
  mapped.sort((a, b) => Number(b.station === 'kitchen') - Number(a.station === 'kitchen'));

  setCache(PRINTER_CACHE_KEY, mapped, PRINTER_CACHE_TTL_MS);
  return mapped;
}

export async function getPrinterRegistry(): Promise<PrinterStation[]> {
  return loadPrintersFromDb();
}

export function invalidatePrinterCache(): void {
  invalidateCache(PRINTER_CACHE_KEY);
}

/**
 * Non-ASCII text is rasterized with the bundled Noto Sans Ethiopic font. This
 * avoids dependence on the printer's installed character tables; the printer
 * must accept GS v 0 raster bit images. PRINTED Status Semantics:
 * - PRINTED means: "Successfully submitted to Windows spooler" (for Windows agents)
 * - PRINTED means: "Successfully sent to TCP printer" (for TCP transport)
 * - PRINTED does NOT guarantee physical paper was printed
 * - Physical confirmation requires printer-specific status polling
 */
/** ESC/POS printers only render the character table they are set to. */
function ascii(text: string): string {
  return sanitizePrintText(text).replace(/[^\x20-\x7e]/g, '?');
}

const MAX_ESC_POS_PAYLOAD_BYTES = 64 * 1024;
const MAX_ESC_POS_LINES = 200;
const MAX_ESC_POS_ITEMS = 100;
const TRUNCATION_LINE = '... (truncated)';
type EscPosTextAlign = 'left' | 'center' | 'right';

function printPayloadLimitExceeded(commands: number[]): boolean {
  if (commands.length > MAX_ESC_POS_PAYLOAD_BYTES) return true;
  return countPrintedLines(Buffer.from(commands)) > MAX_ESC_POS_LINES;
}

function printedLineBoundaries(payload: Buffer): number[] {
  const boundaries: number[] = [];
  for (let index = 0; index < payload.length;) {
    if (
      payload[index] === 0x1d &&
      payload[index + 1] === 0x76 &&
      payload[index + 2] === 0x30 &&
      index + 8 <= payload.length
    ) {
      const widthBytes = payload[index + 4] + payload[index + 5] * 256;
      const heightDots = payload[index + 6] + payload[index + 7] * 256;
      const rasterEnd = index + 8 + widthBytes * heightDots;
      if (rasterEnd <= payload.length) {
        boundaries.push(rasterEnd);
        index = rasterEnd;
        continue;
      }
    }
    if (payload[index] === 0x0a) boundaries.push(index + 1);
    index += 1;
  }
  return boundaries;
}

function countPrintedLines(payload: Buffer): number {
  return printedLineBoundaries(payload).length;
}

/** Keep only complete printed lines, then reset printer state and show the cutoff. */
function capEscPosPayload(commands: number[]): Buffer {
  const payload = Buffer.from(commands);
  const boundaries = printedLineBoundaries(payload);
  const lines = boundaries.length;
  if (payload.length <= MAX_ESC_POS_PAYLOAD_BYTES && lines <= MAX_ESC_POS_LINES) return payload;

  const truncationTail = Buffer.concat([
    Buffer.from([0x1b, 0x40, 0x1b, 0x61, 0x00]),
    Buffer.from(`${TRUNCATION_LINE}\n`, 'ascii'),
    Buffer.from([0x1d, 0x56, 0x42, 0x00]),
  ]);
  const prefixLimit = MAX_ESC_POS_PAYLOAD_BYTES - truncationTail.length;
  let prefixLength = 0;
  for (const boundary of boundaries.slice(0, MAX_ESC_POS_LINES - 1)) {
    if (boundary > prefixLimit) break;
    prefixLength = boundary;
  }
  return Buffer.concat([payload.subarray(0, prefixLength), truncationTail]);
}

/** Characters that fit on one line of the configured paper. */
export function ticketColumns(settings: PrintLayoutSettings): number {
  return settings.paperSize === '58mm' ? 32 : 48;
}

function appendEscPosLine(
  commands: number[],
  text: string,
  columns: number,
  alignment: EscPosTextAlign = 'left',
): void {
  const safeText = sanitizePrintText(text);
  if (containsNonAscii(safeText)) {
    commands.push(...renderEscPosRasterLine(safeText, (columns * 12) as 384 | 576, alignment));
    return;
  }

  const output = alignment === 'center' ? centerLine(safeText, columns) : ascii(safeText);
  commands.push(...Buffer.from(`${output}\n`, 'ascii'));
}

function centerLine(text: string, columns: number): string {
  const clean = ascii(text).trim();
  if (!clean) return '';
  const pad = Math.max(0, Math.floor((columns - clean.length) / 2));
  return `${' '.repeat(pad)}${clean}`;
}

/** Word-wrap, splitting words longer than one line instead of truncating them. */
function wrapLine(text: string, columns: number): string[] {
  // Bound work for legacy records or direct callers that bypass the request
  // schema. The final builder cap below still applies across the whole ticket.
  const source = text.length > MAX_ESC_POS_PAYLOAD_BYTES
    ? text.slice(0, MAX_ESC_POS_PAYLOAD_BYTES)
    : text;
  let truncated = source.length < text.length;
  const safeSource = sanitizePrintText(source);
  const lines: string[] = [];
  const maxContentLines = MAX_ESC_POS_LINES - 1;

  if (containsNonAscii(safeSource)) {
    const wrapped = wrapRasterText(safeSource, columns * 12, maxContentLines);
    if (wrapped.truncated || truncated) wrapped.lines.push(TRUNCATION_LINE);
    return wrapped.lines;
  }

  const words = ascii(safeSource).trim().split(/\s+/).filter(Boolean);
  let current = '';

  const pushLine = (line: string): boolean => {
    if (lines.length >= maxContentLines) {
      truncated = true;
      return false;
    }
    lines.push(line);
    return true;
  };

  outer: for (const word of words) {
    let remaining = word;
    while (remaining.length > columns) {
      if (current) {
        if (!pushLine(current)) break outer;
        current = '';
      }
      if (!pushLine(remaining.slice(0, columns))) break outer;
      remaining = remaining.slice(columns);
    }
    if (!current) current = remaining;
    else if (current.length + 1 + remaining.length <= columns) current += ` ${remaining}`;
    else {
      if (!pushLine(current)) break outer;
      current = remaining;
    }
  }

  if (current && !pushLine(current)) truncated = true;
  if (truncated) lines.push(TRUNCATION_LINE);
  return lines;
}

export function buildEscPosKitchenTicket(
  order: {
    clientOrderId: string;
    tableNumber: string;
    waiterName?: string;
    createdAt: Date | string;
    items: Array<{ name: string; nameAmharic?: string | null; quantity: number; notes?: string }>;
  },
  settings: PrintLayoutSettings = DEFAULT_PRINT_LAYOUT_SETTINGS,
): Buffer {
  const columns = ticketColumns(settings);
  const divider = '-'.repeat(columns);
  const commands: number[] = [];

  commands.push(0x1b, 0x40); // initialise

  if (settings.showBusinessName && settings.businessName.trim()) {
    commands.push(0x1b, 0x61, 0x01); // centre
    commands.push(0x1b, 0x45, 0x01); // bold
    for (const line of wrapLine(settings.businessName.toUpperCase(), columns)) {
      appendEscPosLine(commands, line, columns, 'center');
      if (printPayloadLimitExceeded(commands)) break;
    }
    commands.push(0x1b, 0x45, 0x00);
    commands.push(...Buffer.from(`${divider}\n`, 'ascii'));
  }

  // Keep the metadata order in step with the kitchen-ticket preview.
  if (settings.showReceiptNumber) {
    appendEscPosLine(commands, `Order Ref: ${order.clientOrderId.slice(0, 8)}`, columns);
  }
  if (settings.showCashierName) {
    appendEscPosLine(commands, `Waiter: ${(order.waiterName || 'Staff').slice(0, columns - 8)}`, columns);
  }
  if (settings.showDateTime) {
    const formattedDate = printDateTime(order.createdAt);
    appendEscPosLine(commands, `Date: ${formattedDate}`, columns);
  }
  appendEscPosLine(commands, `Table: #${order.tableNumber.slice(0, columns - 8)}`, columns);
  commands.push(...Buffer.from(`${divider}\n`, 'ascii'));

  commands.push(0x1b, 0x61, 0x01);
  commands.push(0x1d, 0x21, 0x11);
  commands.push(0x1b, 0x45, 0x01);
  commands.push(...Buffer.from(`${centerLine('KITCHEN TICKET', Math.floor(columns / 2))}\n`, 'ascii'));
  commands.push(0x1b, 0x45, 0x00);
  commands.push(0x1d, 0x21, 0x00);
  commands.push(0x1b, 0x61, 0x00);

  const quantityWidth = 5;
  const nameWidth = columns - quantityWidth;
  commands.push(0x1b, 0x45, 0x01);
  commands.push(...Buffer.from(`${'ITEMS'.padEnd(nameWidth, ' ')}QTY\n`, 'ascii'));
  commands.push(0x1b, 0x45, 0x00);
  const itemCount = Math.min(order.items.length, MAX_ESC_POS_ITEMS);
  itemLoop: for (let index = 0; index < itemCount; index += 1) {
    const item = order.items[index];
    const displayName = item.nameAmharic?.trim() || item.name;
    const nameLines = wrapLine(displayName, nameWidth);
    const quantity = String(item.quantity).slice(-quantityWidth).padStart(quantityWidth, ' ');
    appendEscPosLine(commands, `${(nameLines[0] || '').padEnd(nameWidth, ' ')}${quantity}`, columns);
    for (const line of nameLines.slice(1)) {
      appendEscPosLine(commands, line, columns);
      if (printPayloadLimitExceeded(commands)) break itemLoop;
    }
    if (printPayloadLimitExceeded(commands)) break;
    if (item.notes && item.notes.trim()) {
      for (const line of wrapLine(`  -> Note: ${item.notes}`, columns)) {
        appendEscPosLine(commands, line, columns);
        if (printPayloadLimitExceeded(commands)) break itemLoop;
      }
    }
    if (printPayloadLimitExceeded(commands)) break;
  }
  if (order.items.length > itemCount) commands.push(...Buffer.from(`${TRUNCATION_LINE}\n`, 'ascii'));

  commands.push(...Buffer.from(`${divider}\n`, 'ascii'));

  commands.push(0x0a);
  commands.push(0x1d, 0x56, 0x42, 0x00); // cut

  return capEscPosPayload(commands);
}

/** Concatenate complete, cut-terminated copies for a single local print call. */
export function repeatEscPosCopies(payload: Buffer, copies: number): Buffer {
  const count = Math.max(1, Math.min(3, Math.round(copies) || 1));
  return Buffer.concat(Array.from({ length: count }, () => payload));
}

function receiptMoney(amount: number): string {
  const formatted = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(Math.round(amount));
  return `${formatted} ETB`;
}

function receiptPrice(amount: number, width: number): string {
  const exact = receiptMoney(amount);
  if (exact.length <= width) return exact.padStart(width, ' ');

  const compact = `${new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumSignificantDigits: 3,
  }).format(Math.round(amount))} ETB`;
  if (compact.length <= width) return compact.padStart(width, ' ');

  // Keep the leading significant digits visible if even compact notation is
  // too long for a narrow printer's fixed-width price column.
  const marker = '.'.repeat(Math.min(3, width));
  return `${compact.slice(0, Math.max(0, width - marker.length))}${marker}`;
}

function printDateTime(value: Date | string): string {
  const date = new Date(value);
  const datePart = date.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
  const timePart = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  return `${datePart} ${timePart}`;
}

/** Build the customer receipt from the customer-receipt settings preview. */
export function buildEscPosCustomerReceipt(
  order: {
    clientOrderId: string;
    createdAt: Date | string;
    items: Array<{ name: string; nameAmharic?: string | null; quantity: number; unitPrice: number }>;
    totalAmount: number;
  },
  payment: { method: string; amountPaid: number; cashierName: string; paidAt: Date | string },
  settings: PrintLayoutSettings = DEFAULT_PRINT_LAYOUT_SETTINGS,
): Buffer {
  const columns = ticketColumns(settings);
  const divider = '-'.repeat(columns);
  const commands: number[] = [0x1b, 0x40, 0x1b, 0x61, 0x01];
  const centered = (value: string) => {
    for (const line of wrapLine(value, columns)) {
      appendEscPosLine(commands, line, columns, 'center');
      if (printPayloadLimitExceeded(commands)) break;
    }
  };

  if (settings.showBusinessName && settings.businessName.trim()) {
    commands.push(0x1b, 0x45, 0x01);
    centered(settings.businessName.toUpperCase());
    commands.push(0x1b, 0x45, 0x00);
  }
  if (settings.showEmail && settings.businessEmail.trim()) centered(settings.businessEmail);
  if (settings.showBusinessPhone && settings.businessPhone.trim()) centered(settings.businessPhone);
  if (settings.showBusinessAddress && settings.businessAddress.trim()) centered(settings.businessAddress);
  if (
    (settings.showBusinessName && settings.businessName.trim()) ||
    (settings.showEmail && settings.businessEmail.trim()) ||
    (settings.showBusinessPhone && settings.businessPhone.trim()) ||
    (settings.showBusinessAddress && settings.businessAddress.trim())
  ) commands.push(...Buffer.from(`${divider}\n`, 'ascii'));

  commands.push(0x1b, 0x61, 0x00);
  if (settings.showReceiptNumber) appendEscPosLine(commands, `Receipt #: ${order.clientOrderId.slice(0, 8)}`, columns);
  if (settings.showCashierName) appendEscPosLine(commands, `Cashier: ${payment.cashierName.slice(0, columns - 9)}`, columns);
  if (settings.showDateTime) {
    const date = printDateTime(payment.paidAt);
    appendEscPosLine(commands, `Date: ${date}`, columns);
  }
  commands.push(...Buffer.from(`${divider}\n`, 'ascii'));

  const qtyWidth = 4;
  const priceWidth = settings.paperSize === '58mm' ? 12 : 15;
  const nameWidth = columns - qtyWidth - priceWidth;
  commands.push(0x1b, 0x45, 0x01);
  commands.push(...Buffer.from(`${'ITEMS'.padEnd(nameWidth)}${'QTY'.padStart(qtyWidth)}${'PRICE'.padStart(priceWidth)}\n`, 'ascii'));
  commands.push(0x1b, 0x45, 0x00);
  const itemCount = Math.min(order.items.length, MAX_ESC_POS_ITEMS);
  itemLoop: for (let index = 0; index < itemCount; index += 1) {
    const item = order.items[index];
    const nameLines = wrapLine(item.nameAmharic?.trim() || item.name, nameWidth);
    const quantity = String(item.quantity).slice(-qtyWidth).padStart(qtyWidth);
    const price = receiptPrice(item.unitPrice, priceWidth);
    appendEscPosLine(commands, `${(nameLines[0] || '').padEnd(nameWidth)}${quantity}${price}`, columns);
    for (const line of nameLines.slice(1)) {
      appendEscPosLine(commands, line, columns);
      if (printPayloadLimitExceeded(commands)) break itemLoop;
    }
    if (printPayloadLimitExceeded(commands)) break;
  }
  if (order.items.length > itemCount) commands.push(...Buffer.from(`${TRUNCATION_LINE}\n`, 'ascii'));

  const subtotal = order.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const tax = order.totalAmount - subtotal;
  const row = (label: string, value: string) => {
    const left = ascii(label).slice(0, Math.max(1, columns - value.length - 1));
    commands.push(...Buffer.from(`${left}${' '.repeat(Math.max(1, columns - left.length - value.length))}${value}\n`, 'ascii'));
  };
  commands.push(...Buffer.from(`${divider}\n`, 'ascii'));
  if (settings.taxDisplay === 'show') {
    row('Subtotal', receiptMoney(subtotal));
    if (tax !== 0) row('Tax', receiptMoney(tax));
  } else if (settings.taxDisplay === 'included' && tax !== 0) {
    row('Tax included', receiptMoney(tax));
  }
  commands.push(0x1b, 0x45, 0x01);
  row('Total', receiptMoney(order.totalAmount));
  commands.push(0x1b, 0x45, 0x00);
  if (settings.showPaymentMethod || settings.showAmountPaid || settings.showChange) {
    commands.push(...Buffer.from(`${divider}\n`, 'ascii'));
    if (settings.showPaymentMethod) {
      const methods: Record<string, string> = { CASH: 'Cash', CARD: 'Card', MOBILE: 'Mobile' };
      row('Payment', methods[payment.method] || ascii(payment.method.slice(0, columns)));
    }
    if (settings.showAmountPaid) row('Amount Paid', receiptMoney(payment.amountPaid));
    if (settings.showChange) row('Change', receiptMoney(Math.max(0, payment.amountPaid - order.totalAmount)));
  }
  if (settings.bottomMessage.trim() || settings.secondaryBottomMessage.trim()) {
    commands.push(...Buffer.from(`${divider}\n`, 'ascii'));
  }
  if (settings.bottomMessage.trim()) centered(settings.bottomMessage);
  if (settings.secondaryBottomMessage.trim()) centered(settings.secondaryBottomMessage);
  commands.push(...Buffer.from('\n', 'ascii'), 0x1d, 0x56, 0x42, 0x00);
  return capEscPosPayload(commands);
}

/** The diagnostic slip behind Test Print, using the kitchen ticket paper size. */
export function buildEscPosTestSlip(
  transportLabel: string,
  settings: PrintLayoutSettings = DEFAULT_PRINT_LAYOUT_SETTINGS,
): Buffer {
  const columns = ticketColumns(settings);
  const commands: number[] = [0x1b, 0x40, 0x1b, 0x61, 0x01];

  if (settings.showBusinessName && settings.businessName.trim()) {
    for (const line of wrapLine(settings.businessName, columns)) {
      appendEscPosLine(commands, line, columns, 'center');
      if (printPayloadLimitExceeded(commands)) break;
    }
  }

  commands.push(0x1d, 0x21, 0x11);
  commands.push(...Buffer.from(`${centerLine('TEST PRINT', Math.floor(columns / 2))}\n\n`, 'ascii'));
  commands.push(0x1d, 0x21, 0x00);
  appendEscPosLine(commands, `If you can read this, ${transportLabel} printing is working.`, columns, 'center');
  commands.push(0x0a);

  commands.push(0x0a, 0x0a, 0x1d, 0x56, 0x42, 0x00);
  return capEscPosPayload(commands);
}

/**
 * Turns a raw printing error into a short, human sentence. Floor staff should
 * never have to read "navigator.bluetooth.getDevices is not supported in this
 * browser" — they only need to know the ticket didn't print and what to do.
 */
const PLAIN_PRINT_REASONS: Array<{ match: RegExp; text: string }> = [
  // Claim contention comes first: Chromium's wording contains "interface",
  // which the generic device rules would otherwise claim.
  { match: /claim|another window|another program|in use/i, text: 'another window or program is using the printer' },
  // The rules below also match the sentences this function produces, so
  // normalising an already-normalised error is safe.
  { match: /paper jam|jammed/i, text: 'there is a paper jam in the printer' },
  { match: /out of paper|no paper|paper out|paper end|paper/i, text: 'the printer is out of paper' },
  { match: /cover open|lid open|cover is open/i, text: "the printer's cover is open" },
  { match: /stopped responding|accepted no data|timeout|timed out|did not respond/i, text: 'the printer stopped responding' },
  { match: /unplug|disconnect|device was lost|lost its connection|cable/i, text: 'the printer was disconnected' },
  { match: /not allowed|permission|denied|security|blocked/i, text: 'this terminal is not allowed to use the printer' },
  { match: /no device selected|no printer was selected|chooser|cancelled|canceled/i, text: 'no printer was selected' },
  { match: /switched off|turned off|powered off|power off/i, text: 'the printer is switched off' },
  { match: /no printer|not configured|not set.?up/i, text: 'no printer is set up for this terminal' },
  { match: /bulk out|not support|unsupported|no endpoint|endpoint|not accept|does not accept/i, text: 'the printer does not accept ticket data' },
  { match: /bluetooth|getDevices|WebBluetooth/i, text: 'the printer is not connected to this device' },
  { match: /usb|WebUSB/i, text: 'the USB printer is not connected' },
  { match: /not found|not permitted|pair/i, text: 'this device does not know the printer yet' },
  { match: /transfer|write failed/i, text: 'the printer did not accept the ticket' },
  { match: /offline|not reachable|unreachable|refused|network|socket|ECONN|EHOST|ENOTFOUND/i, text: 'the printer is not reachable' },
];

export function humanizePrintReason(reason?: string | null): string {
  if (!reason) return 'the printer did not answer';
  for (const rule of PLAIN_PRINT_REASONS) {
    if (rule.match.test(reason)) return rule.text;
  }
  return 'the printer did not answer';
}

/** A complete plain-English sentence for a socket payload or job record. */
export function printFailureSentence(reason?: string | null): string {
  const clause = humanizePrintReason(reason);
  return `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.`;
}

/**
 * Tell everyone who can act that an order's kitchen ticket never made it to
 * paper. The order itself is untouched — it stays on the Tickets page — but the
 * cashier sees a banner and Owner/Manager get a notification in the bell so
 * "nothing printed" is never a silent failure.
 */
export async function notifyKitchenPrintFailure(
  order: { id: string; tableNumber?: string | null },
  reason: string,
  deviceLabel?: string | null,
  kind: 'KITCHEN_TICKET' | 'RECEIPT' = PrintJobKind.KITCHEN_TICKET,
) {
  const tableText = order.tableNumber ? `Table ${order.tableNumber}` : 'A takeout order';
  const printedItem = kind === PrintJobKind.RECEIPT ? 'receipt' : 'kitchen ticket';
  const message = `${tableText}: the ${printedItem} did not print, because ${humanizePrintReason(reason)}. Tap Reprint on the Tickets page.`;

  try {
    await createNotification({
      type: 'PRINTER_FAILURE',
      severity: 'warning',
      message,
      relatedId: order.id,
    });
  } catch (err) {
    logger.error({ err, orderId: order.id }, 'Failed to create printer failure notification');
  }

  emitToLiveOrders('printer:failed', {
    station: 'kitchen',
    device: deviceLabel ?? '',
    orderId: order.id,
    kind,
    failedAt: new Date().toISOString(),
    // Carry the cause so the cashier's banner can name it, not just say that
    // something failed.
    error: printFailureSentence(reason),
  });
}

export const DEFAULT_NETWORK_PRINT_PORT = 9100;
const NETWORK_PRINT_TIMEOUT_MS = 8_000;

/**
 * Send a raw ESC/POS payload straight to a network (Wi-Fi / Ethernet) printer.
 *
 * This is the agentless path: the server opens a TCP connection to the printer
 * and writes the ticket bytes, so nothing has to be paired in a browser and no
 * local print agent has to be running. Resolving means the printer accepted the
 * bytes — the same "submitted" semantics as the USB/Bluetooth paths.
 */
export async function sendToNetworkPrinter(
  ip: string,
  port: number | null | undefined,
  payload: Buffer,
  timeoutMs = NETWORK_PRINT_TIMEOUT_MS,
): Promise<void> {
  const targetPort = port && port > 0 ? port : DEFAULT_NETWORK_PRINT_PORT;
  if (!isAllowedPrinterAddress(ip)) {
    throw new Error('Printer address is outside the allowed private networks.');
  }
  if (!isAllowedPrinterPort(targetPort)) {
    throw new Error('Printer port is not allowed.');
  }

  await new Promise<void>((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };

    socket.setTimeout(timeoutMs);
    socket.once('error', (err) => finish(err));
    socket.once('timeout', () => finish(new Error('Printer connection timed out')));
    socket.once('close', () => finish());

    socket.connect(targetPort, ip, () => {
      socket.write(payload, (writeErr) => {
        if (writeErr) return finish(writeErr);
        // End the stream so the printer flushes the ticket, then 'close' resolves.
        socket.end();
      });
    });
  });
}

export async function enqueueKitchenPrintJob(
  tx: Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>,
  order: {
    id: string;
    clientOrderId: string;
    tableNumber: string;
    waiterName?: string;
    createdAt: Date | string;
    items: Array<{ name: string; nameAmharic?: string | null; quantity: number; notes?: string }>;
  }
) {
  const printers = await getPrinterRegistry();
  const kitchenPrinter = resolveKitchenPrinter(printers);
  if (!kitchenPrinter) {
    logger.warn('No kitchen printer configured in registry.');
    return null;
  }

  const settings = await getReceiptSettings();
  const ticketBuffer = buildEscPosKitchenTicket(order, settings.kitchenTicket);
  const payloadBase64 = ticketBuffer.toString('base64');

  // "Number of Copies" is a layout setting: queue one job per copy so the
  // existing USB/Bluetooth/network paths print each without special-casing a
  // repeat command (ESC/POS has no portable one).
  let firstJob: Awaited<ReturnType<typeof tx.printJob.create>> | null = null;
  for (let copy = 0; copy < settings.kitchenTicket.copies; copy += 1) {
    const job = await tx.printJob.create({
      data: {
        orderId: order.id,
        station: kitchenPrinter.station,
        transport: kitchenPrinter.transport as PrintTransport,
        kind: PrintJobKind.KITCHEN_TICKET,
        printerMacAddress: kitchenPrinter.macAddress,
        printerVendorId: kitchenPrinter.vendorId,
        printerProductId: kitchenPrinter.productId,
        payloadBase64,
        status: PrintJobStatus.QUEUED,
        queuedAt: new Date(),
      },
    });
    if (!firstJob) firstJob = job;
  }

  return firstJob;
}

