import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import enCashier from '../locales/en/cashier.json';
import enCommon from '../locales/en/common.json';

/**
 * A kitchen reprint is fire-and-forget: `POST /print-jobs/reprint/:orderId`
 * queues the job and answers 201, so a printer that rejects it can only be
 * learned from the socket. The cashier is standing at the desk with a customer
 * in front of them — a silent failure means food never starts. These tests pin
 * that a reprint failure is announced (and stays on screen until fixed),
 * whether the backend reports it as `printJob:failed` or lets the printing
 * agent acknowledge it through `printJob:updated`.
 */

vi.mock('../api/axiosClient', () => ({
  axiosClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('../store/toastStore', () => ({ useToastStore: vi.fn() }));
vi.mock('../store/authStore', () => ({ useAuthStore: vi.fn() }));
vi.mock('../store/headerStore', () => ({
  useHeaderStore: () => ({ setPageTitle: vi.fn(), setShowDateRange: vi.fn(), title: '', subtitle: '' }),
}));
vi.mock('../store/socketStore', () => ({ useSocketStore: vi.fn() }));
vi.mock('../hooks/useHardwarePrinter', () => ({
  printTestSlip: vi.fn(),
  prepareKitchenTicketPrinter: vi.fn().mockResolvedValue('Kitchen printer'),
  printKitchenTicket: vi.fn(),
}));
vi.mock('react-i18next', () => {
  const resolve = (obj: unknown, path: string): unknown =>
    path.split('.').reduce<any>((acc, key) => (acc == null ? acc : acc[key]), obj);
  return {
    useTranslation: (ns?: string) => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        // `cashier` is the page's own namespace; anything else (including the
        // default `common`) resolves against the shared catalog.
        const bundle = ns === 'cashier' ? enCashier : enCommon;
        const baseValue = resolve(bundle, key);
        const value = typeof opts?.count === 'number'
          ? resolve(bundle, `${key}_${opts.count === 1 ? 'one' : 'other'}`) ?? baseValue
          : baseValue;
        if (typeof value === 'string') {
          return value.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(opts?.[k] ?? ''));
        }
        return opts?.defaultValue || key;
      },
      i18n: { language: 'en' },
    }),
  };
});

import { CashierTicketsPage } from '../pages/cashier/CashierTicketsPage';
import { axiosClient } from '../api/axiosClient';
import { useToastStore } from '../store/toastStore';
import { useAuthStore } from '../store/authStore';
import { useSocketStore } from '../store/socketStore';
import { prepareKitchenTicketPrinter, printKitchenTicket } from '../hooks/useHardwarePrinter';

/** Minimal socket stand-in that records listeners so the test can emit events. */
const makeSocket = () => {
  const handlers = new Map<string, Set<(payload?: any) => void>>();
  return {
    on: (event: string, fn: (payload?: any) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(fn);
    },
    off: (event: string, fn: (payload?: any) => void) => {
      handlers.get(event)?.delete(fn);
    },
    emit: (event: string, payload?: any) => {
      handlers.get(event)?.forEach((fn) => fn(payload));
    },
  };
};

const ORDER = {
  id: 'o1',
  clientOrderId: 'ord-abc123',
  tableNumber: '3',
  waiterId: 'w1',
  waiter: { id: 'w1', name: 'Abebe' },
  items: [{ menuItemId: 'm1', name: 'Coffee', unitPrice: 500, quantity: 1, notes: '' }],
  totalAmount: 500,
  status: 'SUBMITTED',
  settlementStatus: 'UNSETTLED',
  isPaid: false,
  paymentMethod: 'NONE',
  createdAt: new Date().toISOString(),
  // The failed kitchen job — this is what a reprint is trying to replace.
  latestPrintJob: {
    id: 'job-1',
    station: 'kitchen',
    status: 'FAILED',
    attempts: 1,
    maxAttempts: 3,
    createdAt: new Date().toISOString(),
  },
};

let addToast: ReturnType<typeof vi.fn>;
let socket: ReturnType<typeof makeSocket>;

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <CashierTicketsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

/** Reprint the visible ticket, then report whatever the printer did. */
const reprintAndFail = async (event: 'printJob:failed' | 'printJob:updated', kind?: 'KITCHEN_TICKET' | 'RECEIPT') => {
  renderPage();
  expect(await screen.findByText('Table 3')).toBeInTheDocument();

  fireEvent.click(screen.getByLabelText('Reprint kitchen ticket'));
  await waitFor(() =>
    expect(axiosClient.post).toHaveBeenCalledWith('/print-jobs/reprint/o1', {}),
  );

  await act(async () => {
    // `printJob:failed` carries the order; an agent's ack carries only the job.
    socket.emit(
      event,
      event === 'printJob:failed'
        ? { jobId: 'job-1', orderId: 'o1', station: 'kitchen', kind, error: 'The printer is out of paper.' }
        : { jobId: 'job-1', orderId: 'o1', status: 'FAILED', kind, error: 'The printer is out of paper.' },
    );
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  addToast = vi.fn();
  socket = makeSocket();
  (useToastStore as any).mockReturnValue({ addToast });
  (useAuthStore as any).mockReturnValue({ user: { id: 'c1', role: 'CASHIER' } });
  (useSocketStore as any).mockReturnValue({ socket, isConnected: true });
  (axiosClient.get as any).mockImplementation((url: string) =>
    url === '/orders'
      ? Promise.resolve({ data: [ORDER] })
      : url === '/settings/printers'
        ? Promise.resolve({ data: [{ station: 'kitchen', transport: 'USB', vendorId: '04b8', productId: '0e15' }] })
        : Promise.resolve({ data: { value: '12' } }),
  );
  (axiosClient.post as any).mockResolvedValue({ data: { id: 'job-2' } });
});

describe('cashier reprint failures', () => {
  it('queues a USB reprint for the local print agent', async () => {
    renderPage();
    expect(await screen.findByText('Table 3')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Reprint kitchen ticket'));

    await waitFor(() =>
      expect(axiosClient.post).toHaveBeenCalledWith('/print-jobs/reprint/o1', {}),
    );
    // The print agent owns the terminal's USB/Bluetooth device now; the browser
    // must not open a WebUSB device picker from the reprint click.
    expect(prepareKitchenTicketPrinter).not.toHaveBeenCalled();
    expect(printKitchenTicket).not.toHaveBeenCalled();
  });

  it('tells the cashier when a reprint fails again and keeps it on screen', async () => {
    await reprintAndFail('printJob:failed');

    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', title: 'Reprint failed again' }),
    );
    // The toast is transient; the strip stays until the ticket prints.
    expect(await screen.findByText('Kitchen print failed')).toBeInTheDocument();
    expect(screen.getByText('The printer did not accept the ticket.')).toBeInTheDocument();
    expect(screen.queryByText('The printer is out of paper.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reprint Table 3/i })).toBeInTheDocument();
  });

  it('reports a failure acknowledged through printJob:updated, which has no order id', async () => {
    await reprintAndFail('printJob:updated');

    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', title: 'Reprint failed again' }),
    );
    expect(await screen.findByText('Kitchen print failed')).toBeInTheDocument();
  });

  it('shows a clear printer message without technical device details', async () => {
    renderPage();
    expect(await screen.findByText('Table 3')).toBeInTheDocument();

    await act(async () => {
      socket.emit('printer:failed', {
        station: 'kitchen',
        device: 'aVlOPQZUafrbP8z29wXfYQ==',
        orderId: 'o1',
        kind: 'KITCHEN_TICKET',
        failedAt: new Date().toISOString(),
        error: 'The printer is out of paper.',
      });
    });

    expect(await screen.findByText("A kitchen ticket didn't print.")).toBeInTheDocument();
    expect(screen.getByText('Check that the kitchen printer is on and connected, then try again.')).toBeInTheDocument();
    expect(screen.queryByText(/aVlOPQZUafrbP8z29wXfYQ==|The printer is out of paper/)).not.toBeInTheDocument();
  });

  it('uses receipt wording for receipt failures', async () => {
    renderPage();
    expect(await screen.findByText('Table 3')).toBeInTheDocument();

    await act(async () => {
      socket.emit('printer:failed', {
        station: 'kitchen',
        orderId: 'o1',
        kind: 'RECEIPT',
        failedAt: new Date().toISOString(),
        error: 'The printer is out of paper.',
      });
    });

    expect(await screen.findByText("A receipt didn't print.")).toBeInTheDocument();
    expect(screen.getByText('Check that the receipt printer is on and connected, then try again.')).toBeInTheDocument();
  });

  it('uses receipt wording in the job failure toast and inline notice', async () => {
    renderPage();
    expect(await screen.findByText('Table 3')).toBeInTheDocument();

    await act(async () => {
      socket.emit('printJob:updated', {
        jobId: 'job-1',
        orderId: 'o1',
        status: 'FAILED',
        kind: 'RECEIPT',
      });
    });

    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      title: 'Receipt print failed',
      message: expect.stringContaining('receipt'),
    }));
    expect(await screen.findByText('Receipt print failed')).toBeInTheDocument();
  });

  it('clears the failure once the ticket actually prints', async () => {
    await reprintAndFail('printJob:failed');
    expect(await screen.findByText('Kitchen print failed')).toBeInTheDocument();

    await act(async () => {
      socket.emit('printJob:updated', { jobId: 'job-1', orderId: 'o1', status: 'PRINTED' });
    });

    await waitFor(() => expect(screen.queryByText('Kitchen print failed')).not.toBeInTheDocument());
  });
});
