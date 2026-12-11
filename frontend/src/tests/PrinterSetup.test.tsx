import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api/axiosClient', () => ({
  axiosClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('../store/socketStore', () => ({ useSocketStore: vi.fn() }));
vi.mock('../store/toastStore', () => ({ useToastStore: vi.fn() }));
vi.mock('react-i18next', () => {
  // Resolve keys against the real English catalogue so assertions keep reading
  // the UI text users see, not translation keys.
  const en = require('../locales/en/common.json');
  const lookup = (key: string): string =>
    key
      .split('.')
      .reduce<any>((node, part) => (node == null ? undefined : node[part]), en);
  const t = (key: string, options?: any) => {
    const value = typeof lookup(key) === 'string' ? lookup(key) : options?.defaultValue || key;
    if (typeof value === 'string' && options && typeof options === 'object') {
      return value.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(options[name] ?? ''));
    }
    return value;
  };
  return {
    useTranslation: () => ({ t }),
    initReactI18next: { type: '3rdParty', init: () => {} },
    withTranslation: () => (Component: any) => Component,
  };
});

import { OwnerPrinters } from '../pages/owner/OwnerPrinters';
import { axiosClient } from '../api/axiosClient';
import { useSocketStore } from '../store/socketStore';
import { useToastStore } from '../store/toastStore';

const printer = (overrides: Record<string, unknown>) => ({
  macAddress: null,
  hardwareMac: null,
  vendorId: null,
  productId: null,
  ip: null,
  port: null,
  ...overrides,
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <OwnerPrinters />
      </MemoryRouter>
    </QueryClientProvider>,
  );

let addToast: ReturnType<typeof vi.fn>;

/** Web Bluetooth only exists in a secure context, and only in real Chrome. */
const stubBluetooth = (bluetooth: Record<string, unknown>) => {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: bluetooth });
};

const openScanPanel = async () => {
  renderPage();
  await screen.findByText('192.168.1.50');
  fireEvent.click(screen.getByRole('button', { name: /Add Printer/i }));
  await screen.findByText('Transport Type');
};

/**
 * Transport Type is the house filter dropdown, not a native <select> — the
 * test choice is a keypress to open the menu and a click on the option.
 */
const transportTrigger = () => screen.getByRole('button', { name: 'Transport Type' });

const chooseTransport = async (label: string) => {
  fireEvent.keyDown(transportTrigger(), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
};

beforeEach(() => {
  vi.clearAllMocks();
  delete (navigator as any).bluetooth;
  (useSocketStore as any).mockReturnValue({ socket: null, isConnected: false });
  addToast = vi.fn();
  (useToastStore as any).mockReturnValue({ addToast });
  (axiosClient.get as any).mockResolvedValue({
    data: [
      printer({ id: 'p1', station: 'kitchen', transport: 'NETWORK', ip: '192.168.1.50', port: 9100 }),
      printer({ id: 'p2', station: 'printer-2', transport: 'USB', vendorId: '04b8', productId: '0e15' }),
    ],
  });
  (axiosClient.post as any).mockResolvedValue({ data: [] });
});

describe('printer setup', () => {
  it('leads with the ticket printer and never asks for a station', async () => {
    renderPage();

    // The first printer in the registry owns the kitchen tickets.
    expect(await screen.findByText('192.168.1.50')).toBeInTheDocument();
    expect(screen.getAllByText('USB printer').length).toBeGreaterThan(0);
    expect(screen.getByText('Kitchen tickets are sent here.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Add Printer/i }));

    expect(await screen.findByText('Transport Type')).toBeInTheDocument();
    expect(screen.queryByText(/^Station/)).not.toBeInTheDocument();
    expect(document.getElementById('pr-station')).toBeNull();
  });

  it('saves a new printer without a station so the server assigns the routing key', async () => {
    const requestDevice = vi.fn().mockResolvedValue({
      vendorId: 0x04b8,
      productId: 0x0e15,
      productName: 'TM-T20',
    });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(navigator, 'usb', { configurable: true, value: { requestDevice } });

    renderPage();
    await screen.findByText('192.168.1.50');

    fireEvent.click(screen.getByRole('button', { name: /Add Printer/i }));
    await screen.findByText('Transport Type');

    await chooseTransport('USB');
    fireEvent.click(screen.getByRole('button', { name: /Scan for USB printers/i }));
    await waitFor(() => expect(requestDevice).toHaveBeenCalled());

    // The slide-over's own submit button, not the page header one.
    const sheet = within(screen.getByRole('dialog'));
    // The print agent prints to an operating-system queue, so scanning alone
    // is not enough — the operator names the queue installed on that computer.
    fireEvent.change(sheet.getByLabelText('Printer name on the print-agent computer'), {
      target: { value: 'EPSON TM-T20III' },
    });
    fireEvent.click(sheet.getByRole('button', { name: /^Add Printer$/ }));

    await waitFor(() => expect(axiosClient.post).toHaveBeenCalled());
    const [url, body] = (axiosClient.post as any).mock.calls[0];
    expect(url).toBe('/settings/printers');
    expect(body.stations).toHaveLength(3);
    // Order is what decides the ticket printer, so nothing sends a station.
    expect(body.stations.every((s: Record<string, unknown>) => !('station' in s))).toBe(true);
    expect(body.stations[2]).toMatchObject({
      transport: 'USB',
      deviceName: 'EPSON TM-T20III',
      vendorId: '04b8',
      productId: '0e15',
    });
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Printer added' }));
  });

  it('offers only the transports a browser can actually discover', async () => {
    renderPage();
    await screen.findByText('192.168.1.50');

    fireEvent.click(screen.getByRole('button', { name: /Add Printer/i }));
    await screen.findByText('Transport Type');

    // Bluetooth/USB are genuinely discoverable through the browser.
    expect(screen.getByRole('button', { name: /Scan for Bluetooth printers/i })).toBeInTheDocument();

    // Network (Wi-Fi/LAN) was removed: a browser cannot scan a LAN, and the
    // address form only invited typos. New stations are BT or USB only.
    fireEvent.keyDown(transportTrigger(), { key: 'Enter' });
    const options = await screen.findAllByRole('menuitem');
    expect(options.map((o) => o.textContent?.trim())).toEqual(['Bluetooth', 'USB']);

    fireEvent.click(screen.getByRole('menuitem', { name: 'USB' }));
    expect(screen.getByRole('button', { name: /Scan for USB printers/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download Windows package (.zip)' }))
      .toHaveAttribute('href', '/downloads/cms-print-agent-windows.zip');
    expect(screen.getByRole('link', { name: 'Download macOS/Linux package' }))
      .toHaveAttribute('href', '/downloads/cms-print-agent-macos-linux.tar.gz');
    expect(screen.getByRole('link', { name: 'Register an agent' }))
      .toHaveAttribute('href', '/owner/admin?tab=agents');
    expect(screen.queryByText(/Discovered Printers/i)).not.toBeInTheDocument();
    expect(document.getElementById('pr-ip')).toBeNull();
  });

  it('never shows the Bluetooth device id and saves the queue name instead', async () => {
    const requestDevice = vi.fn().mockResolvedValue({ id: 'aB3+/xYzQ0AbCdEfGhIj', name: 'XP-58' });
    stubBluetooth({ requestDevice });
    await openScanPanel();

    fireEvent.click(screen.getByRole('button', { name: /Scan for Bluetooth printers/i }));
    await waitFor(() => expect(requestDevice).toHaveBeenCalled());

    const sheet = within(screen.getByRole('dialog'));
    // The browser id identifies the device to this tab only, so it is never
    // displayed, and the agent's queue name is what actually gets printed to.
    expect(sheet.queryByText(/aB3\+\/xYzQ0AbCdEfGhIj/)).not.toBeInTheDocument();
    expect(sheet.queryByText(/^MAC(?:\s|$)/i)).not.toBeInTheDocument();
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Bluetooth printer found' }));

    fireEvent.change(sheet.getByLabelText('Printer name on the print-agent computer'), {
      target: { value: 'EPSON TM-T20III' },
    });
    fireEvent.click(sheet.getByRole('button', { name: 'Add Printer' }));
    await waitFor(() => expect(axiosClient.post).toHaveBeenCalledWith('/settings/printers', {
      stations: expect.arrayContaining([expect.objectContaining({
        deviceName: 'EPSON TM-T20III',
        macAddress: 'aB3+/xYzQ0AbCdEfGhIj',
      })]),
    }));
  });

  it('never shows a stored MAC or browser device id on the printer card', async () => {
    (axiosClient.get as any).mockResolvedValue({
      data: [printer({
        id: 'bt1',
        station: 'kitchen',
        transport: 'BLUETOOTH',
        macAddress: 'aB3+/xYzQ0AbCdEfGhIj',
        hardwareMac: 'aa-bb-cc-dd-ee-ff',
        deviceName: 'XP-58',
      })],
    });

    renderPage();

    expect(await screen.findByText('XP-58')).toBeInTheDocument();
    expect(screen.queryByText('AA:BB:CC:DD:EE:FF')).not.toBeInTheDocument();
    expect(screen.queryByText(/aB3\+\/xYzQ0AbCdEfGhIj/)).not.toBeInTheDocument();
    expect(screen.queryByText(/MAC/i)).not.toBeInTheDocument();
  });

  it('uses a saved printer name instead of the station label or Bluetooth id', async () => {
    (axiosClient.get as any).mockResolvedValue({
      data: [printer({
        id: 'bt1',
        station: 'kitchen',
        transport: 'BLUETOOTH',
        macAddress: 'aB3+/xYzQ0AbCdEfGhIj',
        deviceName: 'HP27128',
      })],
    });

    renderPage();

    expect(await screen.findByText('HP27128')).toBeInTheDocument();
    // The routing key ("kitchen") stays internal; the card carries the name.
    expect(screen.queryByText('kitchen')).not.toBeInTheDocument();
    expect(screen.queryByText('aB3+/xYzQ0AbCdEfGhIj')).not.toBeInTheDocument();
  });

  it('tells the operator when the browser has Web Bluetooth blocked', async () => {
    const blocked = Object.assign(new Error('Web Bluetooth API globally disabled.'), {
      name: 'NotFoundError',
    });
    stubBluetooth({ requestDevice: vi.fn().mockRejectedValue(blocked) });
    await openScanPanel();

    fireEvent.click(screen.getByRole('button', { name: /Scan for Bluetooth printers/i }));

    // Chrome only logs this to the dev console, so it used to look like a dead button.
    await waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Bluetooth is blocked in this browser' }),
      ),
    );
  });

  it('stays quiet when the operator dismisses the chooser', async () => {
    const cancelled = Object.assign(new Error('User cancelled the requestDevice() chooser.'), {
      name: 'NotFoundError',
    });
    const requestDevice = vi.fn().mockRejectedValue(cancelled);
    stubBluetooth({ requestDevice });
    await openScanPanel();

    fireEvent.click(screen.getByRole('button', { name: /Scan for Bluetooth printers/i }));
    await waitFor(() => expect(requestDevice).toHaveBeenCalled());

    expect(addToast).not.toHaveBeenCalled();
  });

  it('explains that a browser without the API has no permission to grant', async () => {
    // Embedded/in-app browsers hide navigator.bluetooth entirely, so the
    // operator must be told the fix is another browser, not a permission.
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    delete (navigator as any).bluetooth;
    await openScanPanel();

    fireEvent.click(screen.getByRole('button', { name: /Scan for Bluetooth printers/i }));

    await waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Bluetooth scanning unavailable',
          message: expect.stringContaining('cannot ask for permission'),
        }),
      ),
    );
  });

  it('explains a missing Bluetooth adapter before opening the chooser', async () => {
    const requestDevice = vi.fn();
    stubBluetooth({ requestDevice, getAvailability: vi.fn().mockResolvedValue(false) });
    await openScanPanel();

    fireEvent.click(screen.getByRole('button', { name: /Scan for Bluetooth printers/i }));

    await waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Bluetooth not available' }),
      ),
    );
    expect(requestDevice).not.toHaveBeenCalled();
  });
});
