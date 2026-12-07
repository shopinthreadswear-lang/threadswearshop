import "server-only";
import crypto from "crypto";
import Razorpay from "razorpay";

/**
 * Payment gateway abstraction.
 * - `sandbox`: simulated test gateway. Used in local development, or in production only when PAYMENT_PROVIDER=sandbox
 *   is set on purpose. Otherwise the live site takes no online payments (cash on delivery and gift cards only),
 *   so an order can never be marked paid without real money.
 * - `razorpay`: Standard Web Checkout. The order is created in /api/create-order, the customer pays in Razorpay's
 *   window, and /api/verify-payment checks the signature before the order is saved as paid. `charge()` below therefore
 *   never marks an online order as paid: the only path to a paid Razorpay order is the verify route.
 * - `stripe`: implement `createIntent` + `verify` with the official SDK.
 *   Keys are read from env only — never shipped to the client except publishable ids.
 */
export type PaymentInput = {
  method: "upi" | "card" | "netbanking" | "wallet" | "online" | "cod" | "giftcard";
  amount: number; // INR
  orderId: string;
  details?: { cardNumber?: string; vpa?: string; bank?: string; wallet?: string };
};

export type PaymentResult = { ok: true; reference: string; status: "paid" | "cod" } | { ok: false; error: string };

interface Gateway {
  charge(input: PaymentInput): Promise<PaymentResult>;
}

const sandbox: Gateway = {
  async charge({ method, details }) {
    if (method === "cod") return { ok: true, reference: `cod_${crypto.randomBytes(5).toString("hex")}`, status: "cod" };
    // Test triggers: card ending 0002 or UPI "fail@upi" simulate a decline.
    const digits = details?.cardNumber?.replace(/\D/g, "") ?? "";
    if ((method === "card" && digits.endsWith("0002")) || details?.vpa === "fail@upi") {
      return { ok: false, error: "Your payment could not be completed. No amount has been debited — please try another method." };
    }
    return { ok: true, reference: `pay_${crypto.randomBytes(7).toString("base64url")}`, status: "paid" };
  },
};

const razorpay: Gateway = {
  async charge({ method }) {
    if (method === "cod") return { ok: true, reference: `cod_${crypto.randomBytes(5).toString("hex")}`, status: "cod" };
    // Online payments are completed in Razorpay's checkout window and confirmed by /api/verify-payment — never here.
    return { ok: false, error: "Please complete your payment in the secure Razorpay window." };
  },
};

const stripe: Gateway = {
  async charge() {
    if (!process.env.STRIPE_SECRET_KEY) return { ok: false, error: "Payments are temporarily unavailable." };
    // Create a PaymentIntent server-side; confirm on client with Stripe Elements; fulfil on `payment_intent.succeeded` webhook.
    return { ok: false, error: "Stripe integration pending configuration." };
  },
};

/** Card / UPI / net banking / wallets can be offered at checkout. */
export function onlinePaymentsEnabled() {
  const p = process.env.PAYMENT_PROVIDER;
  if (p === "razorpay") return !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
  if (p === "stripe") return !!process.env.STRIPE_SECRET_KEY;
  return p === "sandbox" || process.env.NODE_ENV !== "production";
}

const offline: Gateway = {
  async charge({ method }) {
    if (method === "cod") return { ok: true, reference: `cod_${crypto.randomBytes(5).toString("hex")}`, status: "cod" };
    return { ok: false, error: "Online payment isn’t available yet. Please choose Cash on Delivery." };
  },
};

export function gateway(): Gateway {
  if (!process.env.PAYMENT_PROVIDER && process.env.NODE_ENV === "production") return offline;
  switch (process.env.PAYMENT_PROVIDER) {
    case "razorpay":
      return razorpay;
    case "stripe":
      return stripe;
    default:
      return sandbox;
  }
}

// ─── Razorpay Standard Web Checkout helpers ───────────────────────────────────────────────

/** True when Razorpay is the chosen provider and both keys are present. */
export function usingRazorpay() {
  return process.env.PAYMENT_PROVIDER === "razorpay" && !!process.env.RAZORPAY_KEY_ID?.trim() && !!process.env.RAZORPAY_KEY_SECRET?.trim();
}

/** Server-side Razorpay API client. The key secret never leaves the server. */
export function razorpayClient() {
  const key_id = process.env.RAZORPAY_KEY_ID?.trim();
  const key_secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!key_id || !key_secret) return null;
  return new Razorpay({ key_id, key_secret });
}

/** HMAC-SHA256(order_id + "|" + payment_id, KEY_SECRET) compared in constant time with the signature Razorpay returned. */
export function verifyRazorpaySignature(orderId: string, paymentId: string, signature: string) {
  const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The Razorpay SDK rejects with `{ statusCode, error: { description } }`. */
export function razorpayError(e: unknown): { status: number; description: string } {
  const err = e as { statusCode?: number; error?: { description?: string } } | undefined;
  return { status: err?.statusCode ?? 500, description: err?.error?.description ?? (e instanceof Error ? e.message : "Unknown error") };
}
