import { EventEmitter } from "node:events";
import { redis } from "./db.js";

export type TrackEvent = { type: string; order_id: string; at: string; data?: unknown };
const emitter = new EventEmitter();
emitter.setMaxListeners(0);
let subscriberStarted = false;

export async function startEventBus(): Promise<void> {
  if (subscriberStarted) return;
  subscriberStarted = true;
  const subscriber = redis.duplicate();
  await subscriber.psubscribe("track:order:*");
  subscriber.on("pmessage", (_pattern, _channel, raw) => {
    try {
      const event = JSON.parse(raw) as TrackEvent;
      if (event.order_id) emitter.emit(event.order_id, event);
    } catch (error) {
      console.error("Ignored malformed tracking event", error);
    }
  });
}

export async function publishTrackEvent(event: TrackEvent): Promise<void> {
  try {
    await redis.publish(`track:order:${event.order_id}`, JSON.stringify(event));
  } catch (error) {
    console.error("Tracking publish failed", error);
  }
}

export function subscribeOrder(orderId: string, listener: (event: TrackEvent) => void): () => void {
  emitter.on(orderId, listener);
  return () => emitter.off(orderId, listener);
}
