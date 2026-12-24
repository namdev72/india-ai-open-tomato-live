import "dotenv/config";
import { createHmac, randomUUID } from "node:crypto";

const [orderId, amountText, eventId = `evt_${randomUUID()}`] = process.argv.slice(2);
if (!orderId || !amountText || !Number.isFinite(Number(amountText)) || Number(amountText) <= 0) {
  console.error("Usage: npm run sign:webhook -- <order-uuid> <amount-in-INR> [event-id]");
  process.exit(2);
}
const secret = process.env.WEBHOOK_SECRET;
if (!secret) {
  console.error("Set WEBHOOK_SECRET in .env before signing a mock payment event.");
  process.exit(2);
}
const body = JSON.stringify({ id: eventId, type: "payment.succeeded", data: { order_id: orderId, amount: Number(amountText) } });
const timestamp = Math.floor(Date.now() / 1000).toString();
const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
console.log(JSON.stringify({
  method: "POST",
  path: "/api/payments/webhook",
  header: `X-Signature: t=${timestamp},v1=${signature}`,
  raw_body: body
}, null, 2));
