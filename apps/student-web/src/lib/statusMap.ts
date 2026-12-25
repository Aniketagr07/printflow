import type { OrderStatus, PrintJobStatus } from '../api/orders';

export type StatusTone = 'neutral' | 'indigo' | 'emerald' | 'amber' | 'red';

export interface MappedStatus {
  label: string;
  description: string;
  tone: StatusTone;
  isTerminal: boolean;
}

export const ORDER_STATUS_MAP: Record<OrderStatus, MappedStatus> = {
  CREATED: {
    label: 'Order created',
    description: 'Your print order has been created and is awaiting payment.',
    tone: 'indigo',
    isTerminal: false,
  },
  AWAITING_PAYMENT: {
    label: 'Awaiting payment',
    description: 'Complete the simulated checkout below to confirm your order.',
    tone: 'amber',
    isTerminal: false,
  },
  PAID: {
    label: 'Payment confirmed',
    description: 'Simulated payment verified by the backend.',
    tone: 'emerald',
    isTerminal: true,
  },
  FAILED: {
    label: 'Payment failed',
    description: 'The simulated payment did not succeed. No print job was released.',
    tone: 'red',
    isTerminal: true,
  },
  CANCELLED: {
    label: 'Cancelled',
    description: 'This order was cancelled and will not be printed.',
    tone: 'neutral',
    isTerminal: true,
  },
  REFUNDED: {
    label: 'Refunded',
    description: 'This order was marked refunded.',
    tone: 'neutral',
    isTerminal: true,
  },
};

export const PRINT_JOB_STATUS_MAP: Record<PrintJobStatus, MappedStatus> = {
  QUEUED: {
    label: 'Queued',
    description: 'Waiting for the shop print station to pick up your job.',
    tone: 'indigo',
    isTerminal: false,
  },
  LEASED: {
    label: 'Picked up',
    description: 'Assigned to the shop print station.',
    tone: 'indigo',
    isTerminal: false,
  },
  ACKNOWLEDGED: {
    label: 'Acknowledged',
    description: 'Print station confirmed receipt of your job.',
    tone: 'indigo',
    isTerminal: false,
  },
  DOWNLOADING: {
    label: 'Preparing document',
    description: 'Print station is securely downloading your PDF.',
    tone: 'indigo',
    isTerminal: false,
  },
  VALIDATING: {
    label: 'Verifying PDF',
    description: 'Checking document integrity before sending to the printer.',
    tone: 'indigo',
    isTerminal: false,
  },
  SUBMITTING: {
    label: 'Sending to printer',
    description: 'Submitting document to the shop printer.',
    tone: 'amber',
    isTerminal: false,
  },
  SUBMITTED: {
    label: 'Submitted',
    description: 'Accepted by the Windows Print Spooler.',
    tone: 'amber',
    isTerminal: false,
  },
  SPOOLING: {
    label: 'Printing',
    description: 'Printer spooler is actively processing your document.',
    tone: 'amber',
    isTerminal: false,
  },
  COMPLETED: {
    label: 'Printed (spooler done)',
    description:
      'Spooler reported completion. This does not confirm physical collection from the tray.',
    tone: 'emerald',
    isTerminal: true,
  },
  FAILED: {
    label: 'Print failed',
    description: 'The print attempt failed. Contact shop staff for assistance.',
    tone: 'red',
    isTerminal: true,
  },
  CANCELLED: {
    label: 'Print cancelled',
    description: 'This print job was cancelled.',
    tone: 'neutral',
    isTerminal: true,
  },
  UNKNOWN: {
    label: 'Status unknown',
    description:
      'Print outcome is uncertain. The system will not automatically retry to avoid duplicates.',
    tone: 'amber',
    isTerminal: true,
  },
  RECONCILIATION_REQUIRED: {
    label: 'Requires assistance',
    description:
      'Shop staff must verify the printer queue before any retry can proceed.',
    tone: 'amber',
    isTerminal: true,
  },
};

export function mapOrderStatus(status: OrderStatus): MappedStatus {
  return (
    ORDER_STATUS_MAP[status] ?? {
      label: status,
      description: 'Order status updated.',
      tone: 'neutral',
      isTerminal: false,
    }
  );
}

export function mapPrintJobStatus(
  status: PrintJobStatus,
  spoolerJobId?: string | null,
): MappedStatus {
  const isSimulated = Boolean(spoolerJobId && spoolerJobId.startsWith('sim_'));
  if (status === 'COMPLETED' && isSimulated) {
    return {
      label: 'Simulation completed',
      description: 'Simulation completed — no physical pages were printed.',
      tone: 'indigo',
      isTerminal: true,
    };
  }
  return (
    PRINT_JOB_STATUS_MAP[status] ?? {
      label: status,
      description: 'Print status updated.',
      tone: 'neutral',
      isTerminal: false,
    }
  );
}
