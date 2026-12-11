import { useEffect, useRef, useCallback } from 'react';
import i18n from '../i18n';
import { axiosClient } from '../api/axiosClient';
import { useSocketStore } from '../store/socketStore';
import { useAuthStore } from '../store/authStore';
import { useToastStore } from '../store/toastStore';
import { describePrinterFailure, type PrinterFailureCopy } from '../utils/printerErrors';

export interface PrintJob {
  id: string;
  station: string;
  transport: 'BLUETOOTH' | 'USB';
  printerMacAddress: string | null;
  printerVendorId: string | null;
  printerProductId: string | null;
}

let cachedTransports: Set<PrintJob['transport']> | null = null;
let tabClientId: string | null = null;

function getTabClientId(): string {
  if (tabClientId) return tabClientId;
  const storageKey = 'cms-print-client-id';
  try {
    const stored = sessionStorage.getItem(storageKey);
    if (stored) return tabClientId = stored;
    const generated = crypto.randomUUID();
    sessionStorage.setItem(storageKey, generated);
    return tabClientId = generated;
  } catch {
    return tabClientId = crypto.randomUUID();
  }
}

async function canPrintJobOnThisTerminal(job: PrintJob): Promise<boolean> {
  try {
    if (job.transport === 'USB') {
      const devices = await permittedUsbDevices();
      const vendorId = parseInt(job.printerVendorId || '', 16);
      const productId = parseInt(job.printerProductId || '', 16);
      return Number.isFinite(vendorId) && Number.isFinite(productId)
        && devices.some((device: any) => device.vendorId === vendorId && device.productId === productId);
    }
    const bt = (navigator as any).bluetooth;
    if (typeof bt?.getDevices !== 'function' || !job.printerMacAddress) return false;
    const devices = await bt.getDevices();
    return devices.some((device: any) => device.id === job.printerMacAddress);
  } catch {
    return false;
  }
}

function getSupportedTransports() {
  if (cachedTransports) return cachedTransports;
  
  const transports = new Set<PrintJob['transport']>();
  if (typeof navigator !== 'undefined') {
    try {
      if (typeof (navigator as any).usb?.getDevices === 'function') transports.add('USB');
    } catch (e) { /* ignore */ }
    
    try {
      if (typeof (navigator as any).bluetooth?.getDevices === 'function') {
        transports.add('BLUETOOTH');
      }
    } catch (e) { /* ignore */ }
  }
  
  cachedTransports = transports;
  return transports;
}

export function useHardwarePrinter() {
  const { socket } = useSocketStore();
  const { isAuthenticated } = useAuthStore();
  const addToast = useToastStore((s) => s.addToast);
  const isPollingRef = useRef(false);
  // Don't spam the operator: report each device failure at most once a minute.
  const lastNotifiedRef = useRef<Record<string, number>>({});

  const fetchAndProcessJobs = useCallback(async () => {
    if (isPollingRef.current || !isAuthenticated) return;
    const transports = getSupportedTransports();
    // Most browsers do not expose WebBluetooth's getDevices API. Avoid polling
    // and then incorrectly marking every kitchen ticket as failed on devices
    // that cannot print it.
    if (transports.size === 0) return;
    isPollingRef.current = true;

    try {
      const res = await axiosClient.get('/print-jobs/frontend/pending');
      const jobs: PrintJob[] = res.data;
      const clientId = getTabClientId();

      for (const job of jobs.filter((job) => transports.has(job.transport))) {
        // Only the terminal with an existing permission for this exact device
        // may claim the job. Other open POS tabs leave it queued for its owner.
        if (!(await canPrintJobOnThisTerminal(job))) continue;
        try {
          await axiosClient.post(`/print-jobs/frontend/${job.id}/claim`, { clientId });
        } catch (claimError: any) {
          if (claimError.response?.status === 409) continue;
          throw claimError;
        }

        let payloadBase64: string;
        try {
          const payloadResponse = await axiosClient.get(`/print-jobs/frontend/${job.id}/payload`, { params: { clientId } });
          payloadBase64 = payloadResponse.data.payloadBase64;
        } catch (payloadError) {
          console.error(`Could not fetch payload for claimed print job ${job.id}:`, payloadError);
          continue;
        }

        let success = false;
        let errorMessage = '';
        let failure: PrinterFailureCopy | null = null;

        try {
          const payload = Uint8Array.from(atob(payloadBase64), c => c.charCodeAt(0));

          if (job.transport === 'USB') {
            success = await printViaUSB(job, payload);
          } else if (job.transport === 'BLUETOOTH') {
            success = await printViaBluetooth(job, payload);
          }
        } catch (err: any) {
          // Say what actually went wrong in plain language. The raw browser
          // error stays in the console for whoever services the hardware.
          failure = describePrinterFailure(err);
          errorMessage = failure.message;
          // Lead with the sentence staff can act on; keep the raw DOMException
          // on a debug line for whoever services the hardware. Concatenating
          // the raw error into the visible line is what produced messages like
          // "Failed to execute 'claimInterface' on 'USBService'".
          console.error(`Print job ${job.id} did not print: ${failure.message}`);
          console.debug('Printer error details', err);
        }

        if (!success) {
          const now = Date.now();
          const last = lastNotifiedRef.current[job.station] ?? 0;
          if (now - last > 60_000) {
            lastNotifiedRef.current[job.station] = now;
            // Each failure names its own cause and remedy — a busy printer, a
            // disconnected cable and a rejected ticket need different actions.
            const shown = failure ?? describePrinterFailure(null);
            addToast({
              type: 'error',
              title: shown.title,
              message: shown.message,
            });
          }
        }

        // ACK only the job leased to this user and tab.
        await axiosClient.post(`/print-jobs/frontend/${job.id}/ack`, {
          clientId,
          status: success ? 'PRINTED' : 'FAILED',
          error: success ? null : errorMessage,
        });
      }
    } catch (err) {
      console.error('Error fetching pending print jobs:', err);
    } finally {
      isPollingRef.current = false;
    }
  }, [isAuthenticated, addToast]);

  useEffect(() => {
    if (!isAuthenticated) return;
    // The interval is a fallback for a tab which missed a socket event while
    // asleep. Normal printing starts from the `printJob:queued` listener
    // below, so a newly-created ticket is picked up immediately.
    const interval = window.setInterval(fetchAndProcessJobs, 5000);
    void fetchAndProcessJobs();
    return () => clearInterval(interval);
  }, [isAuthenticated, fetchAndProcessJobs]);

  useEffect(() => {
    if (!isAuthenticated || !socket) return;

    const scanNow = () => void fetchAndProcessJobs();
    socket.on('printJob:queued', scanNow);
    socket.on('printJob:retry', scanNow);
    socket.on('connect', scanNow);

    return () => {
      socket.off('printJob:queued', scanNow);
      socket.off('printJob:retry', scanNow);
      socket.off('connect', scanNow);
    };
  }, [isAuthenticated, socket, fetchAndProcessJobs]);

  useEffect(() => {
    if (!isAuthenticated || typeof window === 'undefined') return;

    // A printer can be plugged in after the POS is already open. WebUSB emits
    // these events immediately; the visibility handler covers a POS returning
    // from sleep or a browser that does not expose the hardware event.
    const scanWhenVisible = () => {
      if (document.visibilityState === 'visible') void fetchAndProcessJobs();
    };
    const usb = (navigator as any).usb;
    usb?.addEventListener?.('connect', scanWhenVisible);
    document.addEventListener('visibilitychange', scanWhenVisible);

    return () => {
      usb?.removeEventListener?.('connect', scanWhenVisible);
      document.removeEventListener('visibilitychange', scanWhenVisible);
    };
  }, [isAuthenticated, fetchAndProcessJobs]);

  return null;
}

/**
 * Thrown when somebody else is holding the printer's USB interface, so the
 * operator is told what to close instead of Chromium's raw
 * `NetworkError: Unable to claim interface`.
 */
export class PrinterBusyError extends Error {
  readonly code = 'USB_CLAIM_BUSY';

  constructor() {
    super(i18n.t('printers.printerBusyMsg'));
    this.name = 'PrinterBusyError';
  }
}

/** An error our print path can recognise later without parsing translated text. */
function printError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const CLAIM_ATTEMPTS = 3;
const CLAIM_RETRY_DELAY_MS = 300;

/**
 * A bulk transfer to an unplugged or crashed printer can stay pending forever.
 * The write queue is page-wide, so one hung transfer would silently stop every
 * later ticket in this window — including the poll loop. A ticket never takes
 * this long; give up and let the operator retry.
 */
const USB_TRANSFER_TIMEOUT_MS = 10_000;

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, message: string, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(printError(code, message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Chromium reports every failed platform claim as `NetworkError: Unable to
 * claim interface` (libusb's LIBUSB_ERROR_BUSY underneath). It says nothing
 * about the network: another window, another tab or the OS printer driver
 * (usblp, the Windows spooler) holds the interface, and it usually lets go a
 * moment later.
 */
function isClaimBusyError(err: any): boolean {
  return err?.name === 'NetworkError' && /claim/i.test(String(err?.message ?? ''));
}

/**
 * Send the whole slip. A bulk transfer may complete short of the requested
 * length; treating that as success cuts the ticket off mid-line, so keep
 * sending from where the printer stopped until every byte is out.
 */
async function transferAll(
  targetDevice: any,
  endpointNumber: number,
  payload: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < payload.length) {
    const chunk = payload.subarray(offset);
    const result = await withTimeout<any>(
      targetDevice.transferOut(endpointNumber, chunk),
      USB_TRANSFER_TIMEOUT_MS,
      i18n.t('printers.usbWriteTimeout'),
      'USB_WRITE_TIMEOUT',
    );
    const written = typeof result?.bytesWritten === 'number' ? result.bytesWritten : chunk.length;
    if (written <= 0) {
      throw printError('USB_WRITE_STALLED', i18n.t('printers.usbWriteStalled'));
    }
    offset += Math.min(written, chunk.length);
  }
}

/** The interface and endpoint that actually carry the printer's bytes. */
function findUsbWriteTarget(
  device: any,
): { interfaceNumber: number; endpointNumber: number } | null {
  for (const iface of device.configuration?.interfaces ?? []) {
    for (const alt of iface.alternates ?? []) {
      const endpoint = (alt.endpoints ?? []).find(
        (ep: any) => ep.direction === 'out' && ep.type === 'bulk',
      );
      if (endpoint) {
        return {
          interfaceNumber: iface.interfaceNumber ?? 0,
          endpointNumber: endpoint.endpointNumber,
        };
      }
    }
  }
  return null;
}

/**
 * One write, start to finish: open, claim, send the bytes, then hand the
 * printer straight back.
 *
 * Holding the claim for the lifetime of the page is what the WebUSB examples
 * do for a streaming session, but this app prints a ticket every few minutes
 * from a poll loop. A page that never releases keeps the interface away from
 * every other window and from the OS driver — which is exactly how the *next*
 * job ends up failing with "Unable to claim interface". The interface is
 * released and the device closed in `finally`, even when the write throws.
 */
async function writeUsbNow(targetDevice: any, payload: Uint8Array): Promise<void> {
  try {
    if (!targetDevice.opened) await targetDevice.open();
    if (targetDevice.configuration === null) {
      // Not always configuration 1: ask the device for its own.
      const configuration = targetDevice.configurations?.[0]?.configurationValue ?? 1;
      await targetDevice.selectConfiguration(configuration);
    }

    // Interfaces are only known once a configuration is selected.
    const target = findUsbWriteTarget(targetDevice);
    if (!target) {
      throw printError('USB_NO_ENDPOINT', i18n.t('printers.noBulkEndpoint'));
    }

    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
      try {
        await targetDevice.claimInterface(target.interfaceNumber);
        await transferAll(targetDevice, target.endpointNumber, payload);
        return;
      } catch (err) {
        if (!isClaimBusyError(err)) throw err;
        if (attempt === CLAIM_ATTEMPTS - 1) throw new PrinterBusyError();
        // Give the other window/driver time to finish, then claim again.
        await wait(CLAIM_RETRY_DELAY_MS * (attempt + 1));
      } finally {
        // Let go immediately so the next ticket — or the other terminal — can
        // claim the printer instead of inheriting our claim.
        await targetDevice.releaseInterface(target.interfaceNumber).catch(() => undefined);
      }
    }
  } finally {
    try {
      await targetDevice.close();
    } catch {
      // Already closed or unplugged: nothing to give back.
    }
  }
}

/**
 * Raw ESC/POS write to an already-permitted USB device. Shared by the queued
 * ticket path and by the printer page's Test Print button, so both write bytes
 * to the printer the exact same way.
 *
 * Every write in this page is queued behind the previous one: the poll loop,
 * the Test Print button and a reprint can otherwise overlap, and two writers on
 * one endpoint interleave their bytes into a garbled ticket.
 */
let usbWriteQueue: Promise<unknown> = Promise.resolve();

function writeToUsbDevice(targetDevice: any, payload: Uint8Array): Promise<void> {
  const write = usbWriteQueue.then(() => writeUsbNow(targetDevice, payload));
  // Keep the queue alive after a failure: the next ticket must still print.
  usbWriteQueue = write.catch(() => undefined);
  return write;
}

/** Permitted USB devices, tolerating browsers without the permission API. */
async function permittedUsbDevices(): Promise<any[]> {
  const usb = (navigator as any).usb;
  if (!usb) throw printError('USB_UNSUPPORTED', i18n.t('printers.webUsbUnsupported'));
  if (typeof usb.requestDevice !== 'function') {
    throw printError('USB_UNSUPPORTED', i18n.t('printers.webUsbUnsupported'));
  }
  if (typeof usb.getDevices !== 'function') return [];
  return usb.getDevices();
}

async function printViaUSB(job: PrintJob, payload: Uint8Array): Promise<boolean> {
  if (!(navigator as any).usb) {
    throw printError('USB_UNSUPPORTED', i18n.t('printers.webUsbUnsupported'));
  }

  const vId = parseInt(job.printerVendorId || '0', 16);
  const pId = parseInt(job.printerProductId || '0', 16);

  const devices = await permittedUsbDevices();
  const targetDevice = devices.find((d: any) => d.vendorId === vId && d.productId === pId);

  if (!targetDevice) {
    throw printError('USB_NOT_PAIRED', i18n.t('printers.usbNotPaired'));
  }

  await writeToUsbDevice(targetDevice, payload);

  return true;
}

async function printViaBluetooth(job: PrintJob, payload: Uint8Array): Promise<boolean> {
  if (!(navigator as any).bluetooth) {
    throw printError('BLUETOOTH_UNSUPPORTED', i18n.t('printers.bluetoothUnsupported'));
  }

  const printerId = job.printerMacAddress ?? '';

  // navigator.bluetooth.getDevices() is a newer API, may not be in all browsers
  if (typeof (navigator as any).bluetooth.getDevices !== 'function') {
    throw printError('BLUETOOTH_UNSUPPORTED', i18n.t('printers.bluetoothUnsupported'));
  }

  const devices = await (navigator as any).bluetooth.getDevices();

  // Web Bluetooth IDs are opaque and case-sensitive; never guess or print to
  // a different permitted device when this terminal lacks the configured one.
  const targetDevice = printerId ? devices.find((d: any) => d.id === printerId) : undefined;

  if (!targetDevice) {
    throw printError('BLUETOOTH_NOT_PAIRED', i18n.t('printers.bluetoothNotPaired'));
  }

  await writeToBluetoothDevice(targetDevice, payload);

  return true;
}

/**
 * Raw ESC/POS write to an already-connected BLE device. Shared by the queued
 * ticket path and by the printer page's Test Print button.
 */
async function writeToBluetoothDevice(targetDevice: any, payload: Uint8Array): Promise<void> {
  const server = await targetDevice.gatt?.connect();
  if (!server) throw printError('BLUETOOTH_GATT_FAILED', i18n.t('printers.gattConnectFailed'));

  // Generic UUIDs for ESC/POS BLE printers
  const service = await server.getPrimaryService('000018f0-0000-1000-8000-00805f9b34fb').catch(() =>
    server.getPrimaryService('49535343-fe7d-4ae5-8fa9-9fafd205e455')
  );

  const characteristic = await service.getCharacteristic('00002af1-0000-1000-8000-00805f9b34fb').catch(() =>
    service.getCharacteristic('49535343-8841-43f4-a8d4-ecbe34729bb3')
  );

  // Send in chunks of 512 bytes for BLE limits
  const CHUNK_SIZE = 512;
  for (let i = 0; i < payload.length; i += CHUNK_SIZE) {
    const chunk = payload.slice(i, i + CHUNK_SIZE);
    await characteristic.writeValue(chunk);
  }
}

/** The slip a station's Test Print button sends, as returned by the API. */
export interface TestSlip {
  transport: 'USB' | 'BLUETOOTH';
  printerMacAddress: string | null;
  printerVendorId: string | null;
  printerProductId: string | null;
  payloadBase64: string;
}

export type KitchenPrinterTarget = Pick<
  TestSlip,
  'transport' | 'printerMacAddress' | 'printerVendorId' | 'printerProductId'
>;

type ResolvedKitchenDevice = {
  transport: KitchenPrinterTarget['transport'];
  device: any;
  targetKey: string;
};

let preparedKitchenDevice: ResolvedKitchenDevice | null = null;
let cachedKitchenDevice: ResolvedKitchenDevice | null = null;

function kitchenTargetKey(target: KitchenPrinterTarget): string {
  return [
    target.transport,
    target.printerMacAddress || '',
    target.printerVendorId || '',
    target.printerProductId || '',
  ].join(':');
}

function matchesRememberedKitchenDevice(device: any, transport: KitchenPrinterTarget['transport']): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const saved = JSON.parse(localStorage.getItem(`kitchen-printer:${transport}`) || 'null');
    if (!saved) return false;
    return transport === 'USB'
      ? device.vendorId === saved.vendorId && device.productId === saved.productId && (!saved.serialNumber || device.serialNumber === saved.serialNumber)
      : device.id === saved.id;
  } catch {
    return false;
  }
}

function rememberKitchenDevice(device: any, transport: KitchenPrinterTarget['transport']): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const saved = transport === 'USB'
      ? { vendorId: device.vendorId, productId: device.productId, serialNumber: device.serialNumber || '' }
      : { id: device.id };
    localStorage.setItem(`kitchen-printer:${transport}`, JSON.stringify(saved));
  } catch {
    // Private browsing/storage restrictions must not block printing.
  }
}

/**
 * Resolve a local printer before an API request consumes the click's browser
 * activation. Existing browser permission is reused; a single permitted device
 * is accepted even if saved USB ids drifted from the physical printer.
 */
export async function prepareKitchenTicketPrinter(
  target: KitchenPrinterTarget,
  options: { allowDevicePicker?: boolean } = {},
): Promise<string> {
  const allowDevicePicker = options.allowDevicePicker ?? true;
  const targetKey = kitchenTargetKey(target);
  const alreadyResolved =
    (preparedKitchenDevice?.targetKey === targetKey && preparedKitchenDevice) ||
    (cachedKitchenDevice?.targetKey === targetKey && cachedKitchenDevice);
  if (alreadyResolved) {
    preparedKitchenDevice = alreadyResolved;
    return alreadyResolved.transport === 'USB'
      ? (alreadyResolved.device.productName || `USB ${Number(alreadyResolved.device.vendorId).toString(16)}:${Number(alreadyResolved.device.productId).toString(16)}`)
      : (alreadyResolved.device.name || i18n.t('printers.bluetoothPrinter'));
  }

  if (target.transport === 'USB') {
    const usb = (navigator as any).usb;
    if (!usb?.requestDevice) throw printError('USB_UNSUPPORTED', i18n.t('printers.usbUnsupported'));
    const devices = await permittedUsbDevices();
    const vendorId = parseInt(target.printerVendorId || '0', 16);
    const productId = parseInt(target.printerProductId || '0', 16);
    let device = devices.find((d: any) => d.vendorId === vendorId && d.productId === productId);
    if (!device) device = devices.find((d: any) => matchesRememberedKitchenDevice(d, 'USB'));
    if (!device && devices.length === 1) device = devices[0];
    if (!device && allowDevicePicker) {
      // One browser chooser per pairing attempt; show available printers so an
      // out-of-date saved vendor/product id cannot hide the actual device.
      device = await usb.requestDevice({ filters: [] }).catch(() => null);
    }
    if (!device) {
      throw printError(
        allowDevicePicker ? 'USB_SELECTION_CANCELLED' : 'USB_NOT_PAIRED',
        allowDevicePicker ? i18n.t('printers.noUsbSelected') : i18n.t('printers.usbNotPaired'),
      );
    }
    rememberKitchenDevice(device, 'USB');
    preparedKitchenDevice = { transport: 'USB', device, targetKey };
    cachedKitchenDevice = preparedKitchenDevice;
    return device.productName || `USB ${Number(device.vendorId).toString(16)}:${Number(device.productId).toString(16)}`;
  }

  const bt = (navigator as any).bluetooth;
  if (!bt?.requestDevice) throw printError('BLUETOOTH_UNSUPPORTED', i18n.t('printers.bluetoothUnsupported'));
  const devices = typeof bt.getDevices === 'function' ? await bt.getDevices() : [];
  const printerId = target.printerMacAddress || '';
  let device = printerId
    ? devices.find((d: any) => d.id === printerId || d.name?.includes(printerId))
    : undefined;
  if (!device && printerId) {
    const needle = printerId.toLowerCase();
    device = devices.find((d: any) => d.id?.toLowerCase() === needle || d.name?.toLowerCase().includes(needle));
  }
  if (!device) device = devices.find((d: any) => matchesRememberedKitchenDevice(d, 'BLUETOOTH'));
  if (!device && devices.length === 1) device = devices[0];
  if (!device && allowDevicePicker) {
    device = await bt.requestDevice({
      acceptAllDevices: true,
      optionalServices: ['000018f0-0000-1000-8000-00805f9b34fb', '49535343-fe7d-4ae5-8fa9-9fafd205e455'],
    }).catch(() => null);
  }
  if (!device) {
    throw printError(
      allowDevicePicker ? 'BLUETOOTH_SELECTION_CANCELLED' : 'BLUETOOTH_NOT_PAIRED',
      allowDevicePicker ? i18n.t('printers.noBluetoothSelected') : i18n.t('printers.bluetoothNotPaired'),
    );
  }
  rememberKitchenDevice(device, 'BLUETOOTH');
  preparedKitchenDevice = { transport: 'BLUETOOTH', device, targetKey };
  cachedKitchenDevice = preparedKitchenDevice;
  return device.name || i18n.t('printers.bluetoothPrinter');
}

/** Print a kitchen ticket using the device prepared on the original click. */
export async function printKitchenTicket(slip: TestSlip, printJobId?: string): Promise<void> {
  const prepared = preparedKitchenDevice;
  preparedKitchenDevice = null;
  try {
    if (prepared?.transport !== slip.transport) {
      const message = slip.transport === 'USB' ? i18n.t('printers.noUsbSelected') : i18n.t('printers.noBluetoothSelected');
      throw printError('PRINTER_NOT_PREPARED', message);
    }
    const payload = Uint8Array.from(atob(slip.payloadBase64), (c) => c.charCodeAt(0));
    if (slip.transport === 'USB') await writeToUsbDevice(prepared.device, payload);
    else await writeToBluetoothDevice(prepared.device, payload);
  } catch (error) {
    if (prepared && cachedKitchenDevice?.device === prepared.device) cachedKitchenDevice = null;
    if (printJobId) {
      await axiosClient.post(`/print-jobs/frontend/${printJobId}/ack`, {
        status: 'FAILED',
        error: error instanceof Error ? error.message : String(error),
      }).catch((ackError) => console.error('Failed to acknowledge kitchen ticket failure:', ackError));
    }
    throw error;
  }
  if (printJobId) {
    await axiosClient.post(`/print-jobs/frontend/${printJobId}/ack`, { status: 'PRINTED' })
      .catch((ackError) => console.error('Kitchen ticket printed, but its status could not be acknowledged:', ackError));
  }
}

/**
 * Print a test slip from THIS terminal.
 *
 * Sends a test slip to the printer already configured for this station. Pairing
 * happens in setup, not when the owner presses Test Print.
 */
export const printTestSlip = async (slip: TestSlip, deviceName?: string | null): Promise<void> => {
  // A test slip must go to the printer already configured for this station.
  // Pairing belongs in the setup flow; opening the browser chooser here can
  // silently switch to another device or make every test print ask to pair.
  const payload = Uint8Array.from(atob(slip.payloadBase64), (c) => c.charCodeAt(0));

  if (slip.transport === 'USB') {
    const usb = (navigator as any).usb;
    if (!usb?.getDevices) throw printError('USB_UNSUPPORTED', i18n.t('printers.usbUnsupported'));
    const devices = await permittedUsbDevices();
    const vendorId = parseInt(slip.printerVendorId || '0', 16);
    const productId = parseInt(slip.printerProductId || '0', 16);
    const configuredName = deviceName?.trim().toLowerCase();
    const device = devices.find((candidate: any) => candidate.vendorId === vendorId && candidate.productId === productId)
      || devices.find((candidate: any) => matchesRememberedKitchenDevice(candidate, 'USB'))
      || (configuredName && devices.find((candidate: any) => candidate.productName?.trim().toLowerCase() === configuredName))
      || (devices.length === 1 ? devices[0] : undefined);
    if (!device) throw printError('USB_NOT_PAIRED', i18n.t('printers.usbNotPaired'));
    await writeToUsbDevice(device, payload);
    return;
  }

  const bt = (navigator as any).bluetooth;
  if (typeof bt?.getDevices !== 'function') {
    throw printError('BLUETOOTH_UNSUPPORTED', i18n.t('printers.bluetoothUnsupported'));
  }
  const devices = await bt.getDevices();
  const printerId = slip.printerMacAddress || '';
  const configuredName = deviceName?.trim().toLowerCase();
  const device = devices.find((candidate: any) => candidate.id === printerId || candidate.name?.includes(printerId))
    || (configuredName && devices.find((candidate: any) => candidate.name?.trim().toLowerCase() === configuredName))
    || devices.find((candidate: any) => matchesRememberedKitchenDevice(candidate, 'BLUETOOTH'))
    || (devices.length === 1 ? devices[0] : undefined);
  if (!device) throw printError('BLUETOOTH_NOT_PAIRED', i18n.t('printers.bluetoothNotPaired'));
  await writeToBluetoothDevice(device, payload);
}
