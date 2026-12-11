import React, { useState, useEffect, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { axiosClient } from '../../api/axiosClient';
import { useToastStore } from '../../store/toastStore';
import { useSocketStore } from '../../store/socketStore';
import { Card, CardContent } from '../../components/ui/Card';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { DropdownSelect } from '../../components/ui/DropdownSelect';
import { Badge } from '../../components/ui/Badge';
import { motion, AnimatePresence } from 'framer-motion';
import { Printer, Plus, Pencil, Trash2, Zap, X, AlertCircle, Bluetooth, Usb, ScanLine, Loader2, CheckCircle2, Wifi, type LucideIcon } from 'lucide-react';
import { Tooltip } from '../../components/ui/Tooltip';
import { Sheet } from '../../components/ui/Sheet';
import { AlertDialog } from '../../components/ui/AlertDialog';
import { usePrintersQuery } from '../../hooks/useCachedQueries';
import { LoadingState } from '../../components/common/LoadingState';
import { printTestSlip, type TestSlip } from '../../hooks/useHardwarePrinter';
import i18nInstance from '../../i18n';
import { EmptyState } from '../../components/common/EmptyState';
import { extractErrorMessage } from '../../utils/errorHandler';
import { describePrinterFailure } from '../../utils/printerErrors';

type PrinterTransport = 'BLUETOOTH' | 'USB' | 'NETWORK';

interface PrinterStation {
  id?: string;
  station: string;
  transport: PrinterTransport;
  deviceName?: string | null;
  macAddress: string | null;
  vendorId: string | null;
  productId: string | null;
  ip: string | null;
  port: number | null;
}

interface PrinterStatus {
  [key: string]: 'online' | 'offline' | 'unknown';
}

interface AgentPrinterQueue {
  name: string;
  agentName: string;
  station: string;
  isDefault: boolean;
}

const DEFAULT_NETWORK_PORT = 9100;
const BLUETOOTH_MAC_PATTERN = /(?:^|[^\w])((?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2})(?:$|[^\w])/i;
function getPrinterName(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = value.replace(BLUETOOTH_MAC_PATTERN, ' ').replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  return name || null;
}

const EMPTY_FORM = {
  transport: 'BLUETOOTH' as PrinterTransport,
  deviceName: '',
  macAddress: '',
  vendorId: '',
  productId: '',
  ip: '',
  port: String(DEFAULT_NETWORK_PORT),
};
const EMPTY_PRINTERS: PrinterStation[] = [];

/**
 * Transports an operator can pick, in the order they are offered. Network is
 * not offered for new terminals — a browser cannot scan a LAN, and the manual
 * address form only invited typos — but a legacy station that already points at
 * a network printer keeps it (see the dropdown below).
 */
const TRANSPORT_META: Record<PrinterTransport, { labelKey: string; icon: LucideIcon }> = {
  BLUETOOTH: { labelKey: 'printers.transportBluetooth', icon: Bluetooth },
  USB: { labelKey: 'printers.transportUsb', icon: Usb },
  NETWORK: { labelKey: 'printers.transportNetwork', icon: Wifi },
};

const TRANSPORT_ORDER: PrinterTransport[] = ['BLUETOOTH', 'USB', 'NETWORK'];

/**
 * Chrome reports nearly every Web Bluetooth failure as a `NotFoundError`, so the
 * error name alone carries no information: "globally disabled", "blocked by
 * policy", "no adapter" and a genuine cancel all look identical. Chrome only
 * prints the reason to the dev console, so classify on the message and tell the
 * operator what to do. Returns null for a deliberate cancel (nothing to report).
 */
export function describeScanFailure(err: any): { title: string; message: string } | null {
  const { t } = i18nInstance;
  const message = String(err?.message ?? '');

  // The chooser was dismissed, or the operator picked nothing.
  if (/no device selected|cancel/i.test(message)) return null;

  if (/user gesture/i.test(message)) {
    return { title: t('printers.scanNeedsClick'), message: t('printers.scanNeedsClickMsg') };
  }
  if (/globally disabled/i.test(message)) {
    return {
      title: t('printers.btBlockedTitle'),
      // Web Bluetooth has no permission prompt of its own: consent is granted by
      // picking a device, and a browser that refuses up front never opens that
      // chooser — so there is nothing here the operator could "allow".
      message: t('printers.btBlockedMsg'),
    };
  }
  if (/enterprise policy|denied the browser permission/i.test(message)) {
    return {
      title: t('printers.btPermissionTitle'),
      message: t('printers.btPermissionMsg'),
    };
  }
  if (/adapter not available|low energy not available|not supported on this platform/i.test(message)) {
    return {
      title: t('printers.btOffTitle'),
      message: t('printers.btOffMsg'),
    };
  }

  return {
    title: t('printers.scanFailed'),
    message: message || t('printers.scanFailedMsg'),
  };
}

/**
 * `Bluetooth.getAvailability()` resolves false when the adapter is missing or
 * Web Bluetooth is blocked for this document — the two states where the chooser
 * opens and then fails with nothing but a console line. Older browsers omit the
 * method, so "unknown" must be treated as available and left to requestDevice.
 */
async function bluetoothUnavailableReason(bt: any): Promise<string | null> {
  if (typeof bt?.getAvailability !== 'function') return null;
  try {
    if ((await bt.getAvailability()) !== false) return null;
  } catch {
    return null;
  }
  return i18nInstance.t('printers.btUnavailable');
}

/**
 * Printer stations for this terminal.
 *
 * Owners and managers configure stations; cashiers share the same panel but in
 * read-only mode — they can see the devices and send a test slip, but adding,
 * editing, and removing a station (which can silence kitchen tickets) stays with
 * a manager.
 */
export const OwnerPrinters: React.FC<{ canManage?: boolean }> = ({ canManage = true }) => {
  const { t } = useTranslation();
  const { addToast } = useToastStore();
  const { socket } = useSocketStore();
  const queryClient = useQueryClient();

  const printersQuery = usePrintersQuery();
  // Keep the fallback reference stable. A new [] on every error/loading render
  // retriggered the status effect below, causing an infinite render loop.
  const printers: PrinterStation[] = printersQuery.data ?? EMPTY_PRINTERS;
  const isLoading = printersQuery.isLoading;
  const error = printersQuery.error
    ? extractErrorMessage(printersQuery.error, t('printers.loadFailed'))
    : null;

  const [statuses, setStatuses] = useState<PrinterStatus>({});
  const [slideOverOpen, setSlideOverOpen] = useState(false);
  const [editingPrinter, setEditingPrinter] = useState<PrinterStation | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [isSaving, setIsSaving] = useState(false);
  const [agentPrinterQueues, setAgentPrinterQueues] = useState<AgentPrinterQueue[]>([]);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PrinterStation | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  // Auto-discovery state — the browser finds real Bluetooth/USB devices.
  const [scanning, setScanning] = useState(false);
  const [scannedName, setScannedName] = useState<string | null>(null);
  const [browserDeviceNames, setBrowserDeviceNames] = useState<Record<string, string>>({});

  // Agent queues are reported by the print-agent running beside the printer.
  // Refresh only while setup is open, so newly paired/installed queues appear
  // without reloading the page.
  useEffect(() => {
    if (!slideOverOpen || form.transport === 'NETWORK') return;
    let cancelled = false;
    const loadAgentQueues = async () => {
      try {
        const response = await axiosClient.get('/print-agents/queues');
        const queues = (Array.isArray(response.data) ? response.data : [])
          .flatMap((agent: any) => Array.isArray(agent.printers)
            ? agent.printers.map((printer: any) => ({
                name: String(printer.name || '').trim(),
                agentName: String(agent.name || ''),
                station: String(agent.station || ''),
                isDefault: printer.isDefault === true,
              }))
            : [])
          .filter((queue: AgentPrinterQueue) => queue.name)
          .filter((queue: AgentPrinterQueue, index: number, all: AgentPrinterQueue[]) =>
            all.findIndex((candidate) => candidate.name === queue.name) === index,
          );
        if (!cancelled) setAgentPrinterQueues(queues);
      } catch {
        if (!cancelled) setAgentPrinterQueues([]);
      }
    };
    void loadAgentQueues();
    const timer = window.setInterval(() => { void loadAgentQueues(); }, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [slideOverOpen, form.transport]);

  // One reported queue is an unambiguous choice, so fill it in automatically.
  // Multiple queues stay operator-selectable, and existing edits are preserved.
  useEffect(() => {
    if (
      slideOverOpen
      && !editingPrinter
      && form.transport !== 'NETWORK'
      && !form.deviceName.trim()
      && agentPrinterQueues.length === 1
    ) {
      setForm((current) => current.deviceName.trim()
        ? current
        : { ...current, deviceName: agentPrinterQueues[0].name });
    }
  }, [slideOverOpen, editingPrinter, form.transport, form.deviceName, agentPrinterQueues]);

  const invalidatePrinters = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['printers'] });
  }, [queryClient]);

  useEffect(() => {
    const initStatus: PrinterStatus = {};
    printers.forEach((p) => {
      initStatus[p.station] = 'unknown';
    });
    setStatuses((prev) => {
      const next = { ...initStatus, ...prev };
      const unchanged = Object.keys(next).length === Object.keys(prev).length
        && Object.entries(next).every(([key, value]) => prev[key] === value);
      return unchanged ? prev : next;
    });
  }, [printers]);

  // Read names only from devices this origin has already been allowed to use.
  // This never opens a chooser and lets older printer records show their real
  // advertised name on the terminal that paired them.
  useEffect(() => {
    let cancelled = false;
    const readPairedDeviceNames = async () => {
      const bt = (navigator as any).bluetooth;
      const usb = (navigator as any).usb;
      const [bluetoothDevices, usbDevices] = await Promise.all([
        typeof bt?.getDevices === 'function' ? bt.getDevices().catch(() => []) : Promise.resolve([]),
        typeof usb?.getDevices === 'function' ? usb.getDevices().catch(() => []) : Promise.resolve([]),
      ]);
      const names: Record<string, string> = {};
      printers.forEach((printer) => {
        const key = printer.id || printer.station;
        if (printer.deviceName) {
          names[key] = printer.deviceName;
          return;
        }
        const device = printer.transport === 'BLUETOOTH'
          ? bluetoothDevices.find((candidate: any) =>
              candidate.id === printer.macAddress
              || Boolean(printer.macAddress && candidate.name?.toLowerCase().includes(printer.macAddress.toLowerCase())))
          : printer.transport === 'USB'
            ? usbDevices.find((candidate: any) =>
                Number(candidate.vendorId).toString(16) === printer.vendorId?.toLowerCase()
                && Number(candidate.productId).toString(16) === printer.productId?.toLowerCase())
            : undefined;
        if (device?.name || device?.productName) names[key] = device.name || device.productName;
      });
      if (!cancelled) setBrowserDeviceNames(names);
    };
    void readPairedDeviceNames();
    return () => { cancelled = true; };
  }, [printers]);

  // Subscribe to printer:failed and printer:recovered socket events
  useEffect(() => {
    if (!socket) return;

    const handleFailed = (data: { station: string }) => {
      const p = printers.find((pr) => pr.station === data.station);
      if (p) setStatuses((st) => ({ ...st, [p.station]: 'offline' }));
    };

    const handleRecovered = (data: { station: string }) => {
      const p = printers.find((pr) => pr.station === data.station);
      if (p) setStatuses((st) => ({ ...st, [p.station]: 'online' }));
    };

    socket.on('printer:failed', handleFailed);
    socket.on('printer:recovered', handleRecovered);
    return () => {
      socket.off('printer:failed', handleFailed);
      socket.off('printer:recovered', handleRecovered);
    };
  }, [socket, printers]);

  const setTransport = useCallback((transport: PrinterTransport) => {
    // Switching transport invalidates whatever device was scanned for the old
    // one, so every address field is cleared back to its default.
    setForm((f) => ({
      ...f,
      transport,
      deviceName: '',
      macAddress: '',
      vendorId: '',
      productId: '',
      ip: '',
      port: String(DEFAULT_NETWORK_PORT),
    }));
    setScannedName(null);
  }, []);

  const openAdd = () => {
    setEditingPrinter(null);
    setForm(EMPTY_FORM);
    setScannedName(null);
    setSlideOverOpen(true);
  };

  const openEdit = (printer: PrinterStation) => {
    setEditingPrinter(printer);
    setForm({
      transport: printer.transport,
      deviceName: printer.deviceName || '',
      macAddress: printer.macAddress || '',
      vendorId: printer.vendorId || '',
      productId: printer.productId || '',
      ip: printer.ip || '',
      port: String(printer.port || DEFAULT_NETWORK_PORT),
    });
    setScannedName(
      printer.transport === 'NETWORK'
        ? printer.ip
        : printer.deviceName || (printer.vendorId ? `USB ${printer.vendorId}:${printer.productId}` : null),
    );
    setSlideOverOpen(true);
  };

  /**
   * Scans for real devices through the browser (Web Bluetooth / WebUSB). Nothing
   * is faked: if the browser can't scan, the operator gets told why.
   */
  const handleScan = async () => {
    setScanning(true);
    setScannedName(null);

    try {
      if (form.transport === 'BLUETOOTH') {
        const bt = (navigator as any).bluetooth;
        if (!bt?.requestDevice) {
          addToast({
            type: 'error',
            title: t('printers.btScanUnavailable'),
            // Embedded/in-app browsers and non-Chrome engines hide the API
            // entirely; there is no prompt to accept, so name the real fix.
            message: t('printers.btNoApiMsg'),
          });
          return;
        }
        if (!window.isSecureContext) {
          addToast({
            type: 'error',
            title: t('printers.btScanUnavailable'),
            message: t('printers.btSecureMsg'),
          });
          return;
        }
        // Fail here with a reason instead of opening a chooser that cannot work.
        const unavailable = await bluetoothUnavailableReason(bt);
        if (unavailable) {
          addToast({ type: 'error', title: t('printers.btNotAvailable'), message: unavailable });
          return;
        }
        const device = await bt.requestDevice({
          acceptAllDevices: true,
          optionalServices: [
            '000018f0-0000-1000-8000-00805f9b34fb',
            '49535343-fe7d-4ae5-8fa9-9fafd205e455',
          ],
        });
        if (!device) return;
        // Blink returns an opaque, per-origin device id — never the MAC — and it
        // is case sensitive. Store it exactly as given: printing looks the
        // device up by this value later (useHardwarePrinter).
        const deviceId = String(device.id || '');
        if (!deviceId) {
          addToast({
            type: 'error',
            title: t('printers.btNotIdentified'),
            message: t('printers.btNotIdentifiedMsg'),
          });
          return;
        }
        const deviceName = String(device.name || '');
        setForm((f) => ({ ...f, macAddress: deviceId }));
        setScannedName(deviceName || t('printers.unnamedBluetoothPrinter'));
        addToast({
          type: 'success',
          title: t('printers.btFound'),
          message: deviceName || t('printers.unnamedBluetoothPrinter'),
        });
      } else if (form.transport === 'USB') {
        const usb = (navigator as any).usb;
        if (!usb?.requestDevice) {
          addToast({
            type: 'error',
            title: t('printers.usbScanUnavailable'),
            message: t('printers.usbScanUnavailableMsg'),
          });
          return;
        }
        const device = await usb.requestDevice({ filters: [] });
        if (!device) return;
        const vendorId = Number(device.vendorId).toString(16).padStart(4, '0');
        const productId = Number(device.productId).toString(16).padStart(4, '0');
        const deviceName = String(device.productName || '');
        setForm((f) => ({ ...f, vendorId, productId }));
        setScannedName(deviceName || `USB ${vendorId}:${productId}`);
        addToast({
          type: 'success',
          title: t('printers.usbFound'),
          message: deviceName || `${vendorId}:${productId}`,
        });
      }
    } catch (err: any) {
      const failure = describeScanFailure(err);
      // A dismissed chooser is not an error worth interrupting the operator for.
      if (!failure) return;
      addToast({ type: 'error', ...failure });
    } finally {
      setScanning(false);
    }
  };

  const transportReady =
    form.transport === 'BLUETOOTH'
      ? Boolean(form.deviceName.trim())
      : form.transport === 'USB'
        ? Boolean(form.deviceName.trim())
        : Boolean(form.ip.trim());

  const handleSave = async () => {
    if (!transportReady) {
      addToast({
        type: 'error',
        title: form.transport === 'NETWORK' ? t('printers.enterAddress') : t('printers.agentQueueName'),
        message:
          form.transport === 'NETWORK'
            ? t('printers.enterAddressMsg')
            : t('printers.agentQueueNameHelp'),
      });
      return;
    }

    setIsSaving(true);
    try {
      const payload = {
        transport: form.transport,
        deviceName: form.deviceName.trim() || null,
        macAddress: form.transport === 'BLUETOOTH' ? form.macAddress.trim() : null,
        vendorId: form.transport === 'USB' ? form.vendorId.trim() : null,
        productId: form.transport === 'USB' ? form.productId.trim() : null,
        ip: form.transport === 'NETWORK' ? form.ip.trim() : null,
        port:
          form.transport === 'NETWORK'
            ? parseInt(form.port, 10) || DEFAULT_NETWORK_PORT
            : null,
      };
      if (editingPrinter) {
        const stationId = editingPrinter.id || editingPrinter.station;
        await axiosClient.patch(`/settings/printers/${stationId}`, payload);
        addToast({ type: 'success', title: t('printers.updated') });
      } else {
        const all = printers.map((p) => ({
          transport: p.transport,
          deviceName: p.deviceName ?? null,
          macAddress: p.macAddress,
          vendorId: p.vendorId,
          productId: p.productId,
          ip: p.ip ?? null,
          port: p.port ?? null,
        }));
        await axiosClient.post('/settings/printers', { stations: [...all, payload] });
        addToast({ type: 'success', title: t('printers.added') });
      }
      invalidatePrinters();
      setSlideOverOpen(false);
    } catch (err: any) {
      addToast({ type: 'error', title: t('printers.saveFailed'), message: extractErrorMessage(err) });
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    try {
      const stationId = deleteTarget.id || deleteTarget.station;
      await axiosClient.delete(`/settings/printers/${stationId}`);
      invalidatePrinters();
      addToast({ type: 'success', title: t('printers.removed') });
      setDeleteTarget(null);
    } catch (err: any) {
      addToast({ type: 'error', title: t('printers.deleteFailed'), message: extractErrorMessage(err) });
    } finally {
      setIsDeleting(false);
    }
  };

  const handleTestPrint = async (printer: PrinterStation) => {
    const stationId = printer.id || printer.station;
    const printerName = getPrinterName(browserDeviceNames[stationId] || printer.deviceName)
      || (printer.transport === 'NETWORK'
        ? printer.ip
        : printer.transport === 'BLUETOOTH'
          ? t('printers.unnamedBluetoothPrinter')
          : t('printers.usbPrinter'));
    setTestingId(stationId);
    try {
      const res = await axiosClient.post(`/settings/printers/${stationId}/test-print`);
      const slip = res.data as Partial<TestSlip> | undefined;

      if (slip?.payloadBase64 && (slip.transport === 'USB' || slip.transport === 'BLUETOOTH')) {
        // The slip is printed locally to the configured printer already
        // permitted for this browser. Test Print never opens another pairing chooser.
        await printTestSlip(slip as TestSlip, printer.deviceName || browserDeviceNames[stationId]);
        addToast({
          type: 'success',
          title: t('printers.testSlipPrinted', { station: printerName }),
          message: t('printers.testSlipMsg'),
        });
      } else {
        addToast({ type: 'success', title: t('printers.testSent', { station: printerName }) });
      }
      setStatuses(prev => ({ ...prev, [printer.station]: 'online' }));
    } catch (err: any) {
      // printTestSlip rejects with a coded print failure (busy, unplugged,
      // cancelled); axios rejects with its own shape, which extractErrorMessage
      // knows how to read. Either way the operator gets a cause, not a driver
      // error or a status number.
      const isPrintFailure = err instanceof Error && !('response' in err);
      const failure = isPrintFailure ? describePrinterFailure(err) : null;
      addToast({
        type: 'error',
        title: failure?.title || t('printers.testFailedTitle', { station: printerName }),
        message: failure?.message || extractErrorMessage(err) || t('printers.unreachable'),
      });
      setStatuses(prev => ({ ...prev, [printer.station]: 'offline' }));
    } finally {
      setTestingId(null);
    }
  };

  const deleteTargetId = deleteTarget ? deleteTarget.id || deleteTarget.station : null;

  const getStatusIcon = (station: string) => {
    const st = statuses[station];
    if (st === 'online') return <div className="w-2.5 h-2.5 rounded-full bg-[hsl(var(--success))] shadow-[0_0_6px_hsl(var(--success)/0.5)] animate-pulse" />;
    if (st === 'offline') return <div className="w-2.5 h-2.5 rounded-full bg-destructive shadow-[0_0_6px_hsl(var(--destructive)/0.5)]" />;
    return <div className="w-2.5 h-2.5 rounded-full bg-muted-foreground/30" />;
  };

  const getStatusLabel = (station: string) => {
    const st = statuses[station];
    if (st === 'online') return <Badge variant="success" className="text-[10px]">{t('printers.onlineBadge')}</Badge>;
    if (st === 'offline') return <Badge variant="error" className="text-[10px]">{t('printers.offlineBadge')}</Badge>;
    return <Badge variant="neutral" className="text-[10px]">{t('printers.unknownBadge')}</Badge>;
  };

  return (
    <div className="max-w-7xl mx-auto space-y-5 sm:space-y-6">
      {/* The header "Add Printer" button only shows once at least one printer
          exists — with an empty list the EmptyState's own action is the single
          CTA, so the operator never sees two identical buttons. */}
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-bold">{t('printers.title')}</h3>
          <p className="text-sm text-muted-foreground mt-0.5">
            {canManage
              ? t('printers.subtitleManage')
              : t('printers.subtitleView')}
          </p>
        </div>
        {canManage && printers.length > 0 && (
          <Button id="add-printer-btn" onClick={openAdd}>
            <Plus className="w-4 h-4 mr-2" />{t('printers.add')}
          </Button>
        )}
      </div>

      {isLoading ? (
        <LoadingState className="min-h-0 py-16" />
      ) : error ? (
        <div className="py-12 text-center">
          <AlertCircle className="w-8 h-8 text-destructive mx-auto mb-3" />
          <p className="text-destructive">{error}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void printersQuery.refetch()}>{t('buttons.retry')}</Button>
        </div>
      ) : printers.length === 0 ? (
        <EmptyState
          title={canManage ? t('printers.emptyManageTitle') : t('printers.emptyViewTitle')}
          message={
            canManage
              ? t('printers.emptyManageMsg')
              : t('printers.emptyViewMsg')
          }
          icon={<Printer className="w-7 h-7" />}
          action={
            canManage
              ? {
                  label: t('printers.add'),
                  onClick: openAdd,
                  icon: <Plus className="w-4 h-4 mr-1.5" />,
                }
              : undefined
          }
        />
      ) : (
        <motion.div
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
          initial="hidden" animate="show"
          variants={{ show: { transition: { staggerChildren: 0.06 } } }}
        >
          {printers.map((printer, index) => {
            const stationId = printer.id || printer.station;
            const isTesting = testingId === stationId;
            const isTicketPrinter = index === 0;
            const deviceName = browserDeviceNames[stationId] || printer.deviceName || null;
            const TransportIcon = TRANSPORT_META[printer.transport].icon;
            // Show only what the operator can act on: the device's own name and
            // how it is connected. A MAC address or the browser's opaque
            // Bluetooth device id is never shown — nobody behind the counter can
            // do anything with it, and it only confuses the page.
            const connection = printer.transport === 'NETWORK'
              ? t('printers.networkPrinter')
              : t(TRANSPORT_META[printer.transport].labelKey);
            const displayName = getPrinterName(deviceName)
              || (printer.transport === 'NETWORK' ? printer.ip : null)
              || (printer.transport === 'BLUETOOTH'
                ? t('printers.unnamedBluetoothPrinter')
                : printer.transport === 'USB'
                  ? t('printers.usbPrinter')
                  : (isTicketPrinter ? t('printers.ticketPrinter') : t('printers.printerN', { n: index + 1 })));
            return (
              <motion.div
                key={stationId}
                variants={{ hidden: { opacity: 0, y: 10 }, show: { opacity: 1, y: 0, transition: { type: 'spring', stiffness: 400, damping: 28 } } }}
              >
                <Card className="hover:shadow-md transition-shadow">
                  <CardContent className="p-5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                          <TransportIcon className="h-5 w-5" />
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate font-bold">{displayName}</p>
                            {isTicketPrinter && (
                              <Badge variant="neutral" className="text-[10px]">
                                {t('printers.ticketPrinter')}
                              </Badge>
                            )}
                          </div>
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">{connection}</p>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {getStatusIcon(printer.station)}
                        {getStatusLabel(printer.station)}
                      </div>
                    </div>

                    <p className="mb-4 mt-3 min-h-[1rem] text-xs text-muted-foreground">
                      {isTicketPrinter ? t('printers.kitchenSentHere') : ''}
                    </p>

                    <div className="flex items-center gap-2">
                      <Button
                        id={`test-print-${stationId}`}
                        size="sm"
                        variant="outline"
                        onClick={() => handleTestPrint(printer)}
                        disabled={isTesting}
                        className="flex-1"
                      >
                        <Zap className={`w-3.5 h-3.5 mr-1.5 ${isTesting ? 'animate-bounce' : ''}`} />
                        {isTesting ? t('wizard.sending') : t('printers.testPrint')}
                      </Button>
                      {canManage && (
                        <>
                          <Tooltip label={t('printers.editPrinter')}>
                            <button
                              onClick={() => openEdit(printer)}
                              className="flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                            >
                              <Pencil className="w-4 h-4" />
                            </button>
                          </Tooltip>
                          <Tooltip label={t('printers.deletePrinter')}>
                            <button
                              onClick={() => setDeleteTarget(printer)}
                              className="flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </Tooltip>
                        </>
                      )}
                    </div>
                  </CardContent>
                </Card>
              </motion.div>
            );
          })}
        </motion.div>
      )}

      {/* Add/Edit slide-over — the shared Sheet portals to <body>, so it reaches
          the very top of the viewport instead of stopping at the page padding. */}
      <Sheet
        open={slideOverOpen}
        onClose={() => setSlideOverOpen(false)}
        title={editingPrinter ? t('printers.editTitle') : t('printers.add')}
        className="max-w-sm"
        footer={
          <div className="flex gap-3">
            <Button variant="outline" onClick={() => setSlideOverOpen(false)} className="flex-1">{t('buttons.cancel')}</Button>
            <Button onClick={handleSave} disabled={isSaving} className="flex-1">
              {isSaving ? t('payroll.saving') : (editingPrinter ? t('printers.update') : t('printers.add'))}
            </Button>
          </div>
        }
      >
        <div className="space-y-5">
                <div className="bg-secondary/30 rounded-lg p-4 border border-border/50">
                  <label className="text-xs text-muted-foreground uppercase tracking-wider font-semibold mb-2 block">
                    {t('printers.transportType')}
                  </label>
                  <DropdownSelect
                    ariaLabel={t('printers.transportType')}
                    className="w-full justify-between"
                    contentClassName="max-w-[calc(100vw-3rem)] max-h-72 overflow-y-auto"
                    value={form.transport}
                    onChange={(next) => setTransport(next as PrinterTransport)}
                    options={TRANSPORT_ORDER
                      // Legacy stations only: network printing is no longer
                      // offered for new terminals, but an existing Wi-Fi/LAN
                      // station must keep its transport so an unrelated edit
                      // cannot silently rewrite it.
                      .filter((transport) => transport !== 'NETWORK' || form.transport === 'NETWORK')
                      .map((transport) => ({
                        value: transport,
                        label: t(TRANSPORT_META[transport].labelKey),
                        icon: TRANSPORT_META[transport].icon,
                      }))}
                  />
                  <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                    {t('printers.setupHere')}
                  </p>
                </div>

                {/* Network or Bluetooth/USB specific options */}
                <div className="rounded-xl border border-border bg-secondary/30 p-4 space-y-4">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {form.transport === 'NETWORK' && <Wifi className="h-4 w-4 text-primary" />}
                    {form.transport === 'BLUETOOTH' && <Bluetooth className="h-4 w-4 text-primary" />}
                    {form.transport === 'USB' && <Usb className="h-4 w-4 text-primary" />}
                    {form.transport === 'NETWORK' ? t('printers.networkPrinter') : form.transport === 'BLUETOOTH' ? t('printers.bluetoothPrinter') : t('printers.usbPrinter')}
                  </div>

                  {form.transport !== 'NETWORK' && (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-muted-foreground" htmlFor="printer-device-name">
                        {t('printers.agentQueueName')}
                      </label>
                      {agentPrinterQueues.length > 0 && (
                        <select
                          aria-label={t('printers.discoveredQueueLabel')}
                          value={agentPrinterQueues.some((queue) => queue.name === form.deviceName) ? form.deviceName : ''}
                          onChange={(event) => {
                            if (event.target.value) {
                              setForm((current) => ({ ...current, deviceName: event.target.value }));
                            }
                          }}
                          className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground"
                        >
                          <option value="">{t('printers.discoveredQueuePlaceholder')}</option>
                          {agentPrinterQueues.map((queue) => (
                            <option key={queue.name} value={queue.name}>
                              {queue.name}{queue.isDefault ? ` · ${t('printers.defaultQueue')}` : ''} — {queue.agentName}
                            </option>
                          ))}
                        </select>
                      )}
                      <Input
                        id="printer-device-name"
                        value={form.deviceName}
                        onChange={(event) => setForm((current) => ({ ...current, deviceName: event.target.value }))}
                        placeholder={t('printers.agentQueueNamePlaceholder')}
                      />
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {agentPrinterQueues.length > 0 ? t('printers.discoveredQueueHelp') : t('printers.agentQueueNameHelp')}
                      </p>
                      {agentPrinterQueues.length === 0 && (
                        <div className="space-y-1 pt-1 text-xs">
                          <p className="text-muted-foreground">{t('printers.agentDownloadHint')}</p>
                          <div className="flex flex-wrap gap-x-3 gap-y-1">
                            <a className="font-medium text-primary underline underline-offset-2" href={`${import.meta.env.BASE_URL}downloads/cms-print-agent-windows.zip`} download>
                              {t('printers.agentDownloadWindows')}
                            </a>
                            <a className="font-medium text-primary underline underline-offset-2" href={`${import.meta.env.BASE_URL}downloads/cms-print-agent-macos-linux.tar.gz`} download>
                              {t('printers.agentDownloadUnix')}
                            </a>
                            <Link className="font-medium text-primary underline underline-offset-2" to="/owner/admin?tab=agents">
                              {t('printers.registerAgentLink')}
                            </Link>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {transportReady ? (
                    <div className="flex items-start gap-2 rounded-lg border border-[hsl(var(--success))]/30 bg-[hsl(var(--success))]/10 p-3">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--success))]" />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-foreground">
                          {form.transport === 'NETWORK'
                            ? scannedName ?? t('printers.networkPrinter')
                            : form.deviceName.trim()}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {form.transport === 'NETWORK' ? `IP ${form.ip}:${form.port}` : t('printers.agentQueueName')}
                        </p>
                      </div>
                    </div>
                  ) : form.transport === 'NETWORK' ? (
                    <p className="mt-2 text-xs text-muted-foreground">
                      {t('printers.legacyNetworkNote', { address: form.ip ? ` (${form.ip}${form.port ? `:${form.port}` : ''})` : '' })}
                    </p>
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">
                      {t('printers.scanDetectMsg', { kind: form.transport === 'BLUETOOTH' ? t('printers.bluetoothWord') : 'USB' })}
                      {form.transport === 'BLUETOOTH' && ` ${t('printers.bleOnlyMsg')}`}
                    </p>
                  )}

                  {form.transport !== 'NETWORK' && (
                    <Button
                      type="button"
                      onClick={handleScan}
                      disabled={scanning}
                      className="mt-3 w-full"
                    >
                      {scanning ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          {t('printers.scanning')}
                        </>
                      ) : (
                        <>
                          <ScanLine className="mr-2 h-4 w-4" />
                          {t('printers.scanFor', { kind: form.transport === 'BLUETOOTH' ? t('printers.bluetoothWord') : 'USB' })}
                        </>
                      )}
                    </Button>
                  )}
                </div>
        </div>
      </Sheet>

      {/* Delete confirm — shared AlertDialog, which portals to <body> too. */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!isDeleting) setDeleteTarget(null);
        }}
        onConfirm={handleDelete}
        title={t('printers.removeTitle')}
        description={
          deleteTarget ? (
            <>
              {deleteTargetId === (printers[0]?.id || printers[0]?.station)
                ? t('printers.removeTicketNote')
                : ''}
              {t('printers.removeBody')}{' '}
              {deleteTarget.transport === 'BLUETOOTH'
                ? getPrinterName(browserDeviceNames[deleteTarget.id || deleteTarget.station] || deleteTarget.deviceName)
                  || t('printers.unnamedBluetoothPrinter')
                : deleteTarget.transport === 'USB'
                  ? deleteTarget.deviceName || t('printers.usbPrinter')
                  : `${deleteTarget.ip}${deleteTarget.port ? `:${deleteTarget.port}` : ''}`}{' '}
              {t('printers.removeWillBeRemoved')}
            </>
          ) : null
        }
        confirmText={t('printers.removeConfirm')}
        tone="destructive"
        loading={isDeleting}
      />
    </div>
  );
};
