import crypto from "crypto";
import { orderToken } from "@/lib/server/auth";
import { commitOrder, orderSchema, prepareOrder } from "@/lib/server/checkout";
import { fail, handle, ok, parse, rateLimit } from "@/lib/server/http";
import { gateway } from "@/lib/server/payments";
import { generateOrderId, read } from "@/lib/server/store";

/**
 * Places an order paid by cash on delivery or a gift card (and the local sandbox gateway in development).
 * Razorpay payments never finish here — they go through /api/create-order and /api/verify-payment,
 * which are the only routes that can mark an online order as paid with the Razorpay provider.
 */
export const POST = handle(async (req) => {
  const limited = rateLimit(req, "order", 10);
  if (limited) return limited;
  const parsed = await parse(req, orderSchema);
  if ("error" in parsed) return parsed.error;
  const d = parsed.data;

  const prep = await prepareOrder(d);
  if ("error" in prep) return prep.error;
  const { prepared } = prep;

  if (d.payment.method === "giftcard") {
    const code = d.payment.giftCardCode?.trim().toUpperCase();
    const gc = await read((db) => db.giftCards.find((g) => g.code === code));
    if (!gc || gc.balance < prepared.totals.total) return fail("Your gift card balance doesn't cover this order. Please choose another payment method.", 402);
  }

  const orderId = await read(generateOrderId);
  const charge = d.payment.method === "giftcard"
    ? ({ ok: true, reference: `gc_${crypto.randomBytes(5).toString("hex")}`, status: "paid" } as const)
    : await gateway().charge({ method: d.payment.method, amount: prepared.totals.total, orderId, details: d.payment });
  if (!charge.ok) return fail(charge.error, 402);

  const { order } = await commitOrder(d, prepared, charge, { preferredId: orderId });
  return ok({ orderId: order.id, token: orderToken(order.id, order.accessToken), total: prepared.totals.total });
});
