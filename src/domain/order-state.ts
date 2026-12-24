export const orderStatuses = [
  "PAYMENT_PENDING", "PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"
] as const;
export type OrderStatus = typeof orderStatuses[number];

const next: Record<OrderStatus, readonly OrderStatus[]> = {
  PAYMENT_PENDING: ["PLACED", "CANCELLED"],
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: []
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return next[from].includes(to);
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    throw Object.assign(new Error(`Cannot move an order from ${from} to ${to}.`), {
      code: "INVALID_ORDER_TRANSITION", statusCode: 409
    });
  }
}
