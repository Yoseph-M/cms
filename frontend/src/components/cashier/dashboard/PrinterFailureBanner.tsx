import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { AlertTriangle, X as XIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export interface PrinterFailureEvent {
  station: string;
  /** Human-readable device label (Bluetooth MAC or USB vendor:product). */
  device?: string;
  ip?: string;
  port?: number;
  orderId?: string;
  kind?: 'KITCHEN_TICKET' | 'RECEIPT' | 'TEST';
  failedAt: string;
  /** Plain-English cause from the backend, e.g. "The printer is out of paper." */
  error?: string;
}

export interface PrinterFailureBannerProps {
  failures: PrinterFailureEvent[];
  onDismiss: () => void;
}

export const PrinterFailureBanner: React.FC<PrinterFailureBannerProps> = ({ failures, onDismiss }) => {
  const { t } = useTranslation();
  const kitchenCount = failures.filter((failure) => failure.kind !== 'RECEIPT' && failure.kind !== 'TEST').length;
  const receiptCount = failures.filter((failure) => failure.kind === 'RECEIPT').length;
  const detectedMessages = [
    kitchenCount > 0 && t(kitchenCount === 1 ? 'cashier.printerFailure.kitchen_one' : 'cashier.printerFailure.kitchen_other', { count: kitchenCount }),
    receiptCount > 0 && t(receiptCount === 1 ? 'cashier.printerFailure.receipt_one' : 'cashier.printerFailure.receipt_other', { count: receiptCount }),
  ].filter(Boolean);
  const actions = [
    kitchenCount > 0 && t('cashier.printerFailure.actionKitchen'),
    receiptCount > 0 && t('cashier.printerFailure.actionReceipt'),
  ].filter(Boolean);
  return (
    <AnimatePresence>
      {failures.length > 0 && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          className="bg-gradient-to-r from-rose-500 to-amber-500 text-white px-5 sm:px-6 py-2.5 flex items-center gap-3 z-10 overflow-hidden"
          role="alert"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-sm truncate">
              {detectedMessages.join(' ')}
            </p>
            <p className="truncate text-[11px] opacity-90">
              {actions.join(' ')}
              {failures.length > 1 ? ` ${t('cashier.printerFailure.more', { count: failures.length - 1 })}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            className="ml-auto p-1.5 rounded-md text-white/90 hover:bg-white/20 transition-colors"
            aria-label={t('buttons.dismiss')}
          >
            <XIcon className="w-3.5 h-3.5" />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
