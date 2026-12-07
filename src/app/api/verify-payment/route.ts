import { orderToken } from "@/lib/server/auth";
import { commitOrder, orderSchema, prepareOrder } from "@/lib/server/checkout";
import { fail, handle, ok, rateLimit } from "@/lib/server/http";
import { razorpayClient, razorpayError, usingRazorpay, verifyRazorpaySignature } from "@/lib/server/payments";
import { site } from "@/lib/site";

const KNOWN_METHODS = ["upi", "card", "netbanking", "wallet"];

/**
 * Step 3 of Razorpay Standard Checkout: verify the payment, then save the order as paid.
 *
 * 1. The signature HMAC-SHA256(order_id|payment_id, KEY_SECRET) must match — otherwise nothing is saved.
 * 2. The signature doesn't cover the price, so the Razorpay order's amount must equal the total this
 *    bag costs when re-priced on the server. This stops a cheap order being paid and then "verified" against a dearer bag.
 * 3. Saving is idempotent on the payment id, so a double click or retry never creates a second order.
 */
export const POST = handle(async (req) => {
  const limited = rateLimit(req, "verify-payment", 20);
  if (limited) return limited;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail("We couldn't read that request. Please try again.", 400);
  }
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, ...rest } = body ?? {};
  if (![razorpay_order_id, razorpay_payment_id, razorpay_signature].every((v) => typeof v === "string" && v.length > 0 && v.length < 200)) {
    return fail("Missing payment details.", 400);
  }
  const orderId = razorpay_order_id as string;
  const paymentId = razorpay_payment_id as string;
  const rzp = usingRazorpay() ? razorpayClient() : null;
  if (!rzp) return fail("Online payments aren’t available right now.", 503);

  if (!verifyRazorpaySignature(orderId, paymentId, razorpay_signature as string)) {
    console.warn("[razorpay] signature mismatch", orderId, paymentId);
    return fail(`We couldn’t verify this payment, so your order was not placed. If money was debited, please contact ${site.email} with your payment reference.`, 400);
  }

  const parsed = orderSchema.safeParse(rest);
  if (!parsed.success) return fail(`Your payment (${paymentId}) went through, but we couldn’t read the order details. Please contact ${site.email} with this reference.`, 422);
  const d = parsed.data;

  try {
    const gatewayOrder = await rzp.orders.fetch(orderId);
    // The customer has already paid, so stock is not re-checked here: the order is recorded and any shortfall is handled by the team.
    const prep = await prepareOrder(d, { enforceStock: false });
    if ("error" in prep) return prep.error;
    const { prepared } = prep;

    const expected = Math.round(prepared.totals.total * 100);
    if (Number(gatewayOrder.amount) !== expected || gatewayOrder.currency !== "INR") {
      console.error("[razorpay] amount mismatch", orderId, paymentId, gatewayOrder.amount, expected);
      return fail(`Your payment (${paymentId}) doesn’t match the order total, so the order wasn’t placed. Please contact ${site.email} with this reference.`, 400);
    }

    // Describe how they paid (e.g. "UPI · name@bank") — purely cosmetic, so a failure here must not block the order.
    let method = "online";
    let label = "Razorpay";
    try {
      const pay = await rzp.payments.fetch(paymentId);
      if (pay.order_id && pay.order_id !== orderId) return fail("This payment belongs to a different order.", 400);
      if (KNOWN_METHODS.includes(pay.method)) method = pay.method;
      const card = pay.card as { network?: string; last4?: string } | undefined;
      label =
        pay.method === "upi" ? `UPI${pay.vpa ? ` · ${pay.vpa}` : ""}`
        : pay.method === "card" ? `${card?.network ?? "Card"} ending ${card?.last4 ?? ""}`.trim()
        : pay.method === "netbanking" ? `Net Banking${pay.bank ? ` · ${pay.bank}` : ""}`
        : pay.method === "wallet" ? `Wallet${pay.wallet ? ` · ${pay.wallet}` : ""}`
        : "Razorpay";
    } catch (e) {
      console.warn("[razorpay] couldn't read payment details", razorpayError(e).description);
    }

    const { order } = await commitOrder(d, prepared, { ok: true, reference: paymentId, status: "paid" }, { preferredId: gatewayOrder.receipt, method, label, gatewayOrderId: orderId });
    return ok({ orderId: order.id, token: orderToken(order.id, order.accessToken), total: order.totals.total });
  } catch (e) {
    const { status, description } = razorpayError(e);
    console.error("[razorpay] verify failed", status, description);
    if (status === 401) return fail("We couldn’t authenticate with the payment gateway. Please contact us.", 401);
    return fail(`We received your payment (${paymentId}) but couldn’t finish placing the order. Please contact ${site.email} with this reference — don’t pay again.`, 500);
  }
});
