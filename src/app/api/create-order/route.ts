import { orderSchema, prepareOrder } from "@/lib/server/checkout";
import { fail, handle, ok, parse, rateLimit } from "@/lib/server/http";
import { razorpayClient, razorpayError, usingRazorpay } from "@/lib/server/payments";
import { generateOrderId, read } from "@/lib/server/store";

/**
 * Step 1 of Razorpay Standard Checkout: create the Razorpay order.
 *
 * The amount is never taken from the browser. The bag, promo and delivery choice are re-priced on the server
 * (same rules as placing an order) and that total — in paise — is what Razorpay is asked to collect.
 */
export const POST = handle(async (req) => {
  const limited = rateLimit(req, "create-order", 10);
  if (limited) return limited;
  const parsed = await parse(req, orderSchema);
  if ("error" in parsed) return parsed.error;
  const d = parsed.data;

  if (d.payment.method === "cod" || d.payment.method === "giftcard") return fail("Choose an online payment method.", 422);
  const rzp = usingRazorpay() ? razorpayClient() : null;
  if (!rzp) return fail("Online payments aren’t available right now. Please choose another payment method.", 503);

  const prep = await prepareOrder(d);
  if ("error" in prep) return prep.error;

  const amount = Math.round(prep.prepared.totals.total * 100); // paise
  if (!Number.isFinite(amount) || amount < 100) return fail("The order total is too low to pay online (minimum ₹1).", 422);

  // Our own order number doubles as the Razorpay receipt (max 40 characters), so the two are easy to match.
  const receipt = await read(generateOrderId);
  try {
    const order = await rzp.orders.create({ amount, currency: "INR", receipt });
    return ok({ order_id: order.id, amount: order.amount, currency: order.currency });
  } catch (e) {
    const { status, description } = razorpayError(e);
    console.error("[razorpay] create order failed", status, description);
    if (status === 401) return fail("We couldn’t authenticate with the payment gateway. Please contact us.", 401);
    return fail("We couldn’t start your payment. Please try again.", 500);
  }
});
