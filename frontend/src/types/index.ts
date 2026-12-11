export type Role = 'OWNER' | 'MANAGER' | 'CASHIER' | 'WAITER' | 'COOKER' | 'BARISTA';

export type MenuCategory = 'FOOD' | 'DRINK' | 'DESSERT' | 'OTHER';

export type OrderStatus = 'SUBMITTED' | 'IN_KITCHEN' | 'SERVED' | 'PAID' | 'CANCELLED';

export type PaymentMethod = 'CASH' | 'CARD' | 'MOBILE' | 'NONE';

export type PrintJobStatus = 'QUEUED' | 'PRINTING' | 'PRINTED' | 'FAILED' | 'CANCELLED';
export type PrintJobKind = 'KITCHEN_TICKET' | 'RECEIPT' | 'TEST';

/** Latest kitchen ticket for an order — what actually reached the printer. */
export interface OrderPrintJob {
  id: string;
  station: string;
  kind?: PrintJobKind | null;
  status: PrintJobStatus;
  attempts: number;
  maxAttempts: number;
  lastError?: string | null;
  createdAt: string;
  printedAt?: string | null;
}

export type AttendanceStatus = 'PRESENT' | 'ABSENT' | 'LEAVE' | 'HOLIDAY' | 'HALF_DAY';

export interface User {
  id: string;
  name: string;
  role: Role;
  username?: string | null;
  phone: string;
  avatarUrl?: string | null;
  salaryAmount: number;
  isActive: boolean;
  /** UI language this account prefers ('en' | 'am') — restored on session start. */
  preferredLanguage?: string | null;
  createdAt?: string;
}

export interface MenuItem {
  id: string;
  name: string;
  nameAmharic?: string | null;
  category: MenuCategory;
  price: number;
  sku?: string | null;
  barcode?: string | null;
  cost?: number | null;
  trackInventory?: boolean;
  stockQuantity?: number | null;
  lowStockThreshold?: number | null;
  isAvailable: boolean;
  imageUrl?: string;
  createdAt?: string;
}

export interface OrderItem {
  menuItemId: string;
  name: string;
  nameAmharic?: string | null;
  unitPrice: number;
  quantity: number;
  notes?: string;
}

export interface Order {
  id: string;
  clientOrderId: string;
  tableNumber: string;
  waiterId: string;
  waiter?: { id: string; name: string };
  cashierId?: string | null;
  cashier?: { id: string; name: string } | null;
  items: OrderItem[];
  totalAmount: number;
  status: OrderStatus;
  isPaid: boolean;
  paymentMethod: PaymentMethod;
  cancellationReason?: string;
  cancelledById?: string | null;
  cancelledBy?: { id: string; name: string } | null;
  paidAt?: string | null;
  createdAt: string;
  updatedAt: string;
  /** Newest kitchen print job, when one exists for this order. */
  latestPrintJob?: OrderPrintJob | null;
  // Local client-side status flag for offline sync
  isPendingSync?: boolean;
}

export interface Attendance {
  id: string;
  userId: string;
  user?: { id: string; name: string; role: Role };
  date: string; // YYYY-MM-DD
  status: AttendanceStatus;
  source?: 'MANUAL' | 'SYSTEM_LOGIN';
  note?: string;
}

export interface UserPayment {
  id: string;
  userId: string;
  user?: { id: string; name: string; role: Role; salaryAmount: number };
  paymentDate: string;
  periodMonth: number;
  periodYear: number;
  baseSalary: number;
  paidAmount: number;
  processedBy?: { id: string; name: string };
}
