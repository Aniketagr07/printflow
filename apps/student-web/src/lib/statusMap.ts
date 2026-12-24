import type { OrderStatus } from '../api/orders';

export type StatusTone = 'neutral' | 'indigo' | 'emerald' | 'amber' | 'red';

export interface MappedOrderStatus {
  label: string;
  description: string;
  tone: StatusTone;
  isTerminal: boolean;
}

export const ORDER_STATUS_MAP: Record<OrderStatus, MappedOrderStatus> = {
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
    description:
      'Simulated payment verified by the backend. Physical print dispatch is handled separately by the shop station.',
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

export function mapOrderStatus(status: OrderStatus): MappedOrderStatus {
  return (
    ORDER_STATUS_MAP[status] ?? {
      label: status,
      description: 'Order status updated.',
      tone: 'neutral',
      isTerminal: false,
    }
  );
}
