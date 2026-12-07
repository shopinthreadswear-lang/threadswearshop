import "server-only";
import crypto from "crypto";
import { z } from "zod";
import { site, commerce } from "@/lib/site";
import { getSessionUserId } from "@/lib/server/auth";
import { fail, zEmail, zName, zPhone, zPincode } from "@/lib/server/http";
import type { PaymentResult } from "@/lib/server/payments";
import { coupons, findPromo } from "@/lib/server/promos";
import { availableStock, generateOrderId, newId, read, write } from "@/lib/server/store";
import { getProductById } from "@/data/products";
import { computeTotals, deliveryOptions } from "@/lib/pricing";
import { GIFT_CARD_AMOUNTS, GIFT_CARD_ID } from "@/lib/giftcards";
import type { Order, OrderItem } from "@/lib/types";
import { IMG } from "@/data/images";

/** The checkout payload. Shared by placing an order (COD / gift card) and by the Razorpay create-order / verify-payment routes. */
export const orderSchema = z.object({
  lines: z
    .array(
      z.object({
        productId: z.string().max(20),
        color: z.string().max(40),
        size: z.string().max(20),
        quantity: z.number().int().min(1).max(10),
        giftCard: z.object({ amount: z.number(), recipient: z.string().max(80), recipientEmail: zEmail, message: z.string().max(300).optional() }).optional(),
      }),
    )
    .min(1, "Your bag is empty")
    .max(50),
  contact: z.object({ email: zEmail, phone: zPhone }),
  address: z.object({
    fullName: zName,
    phone: zPhone,
    line1: z.string().trim().min(5, "Enter your house / flat and street").max(120),
    line2: z.string().trim().max(120).optional().or(z.literal("")),
    city: z.string().trim().min(2, "Enter your city").max(60),
    state: z.string().trim().min(2, "Select your state").max(60),
    pincode: zPincode,
    country: z.literal("India"),
  }),
  saveAddress: z.boolean().optional(),
  delivery: z.enum(["standard", "express"]),
  payment: z.object({
    method: z.enum(["upi", "card", "netbanking", "wallet", "online", "cod", "giftcard"]),
    cardNumber: z.string().max(23).optional(),
    vpa: z.string().max(60).optional(),
    bank: z.string().max(40).optional(),
    wallet: z.string().max(40).optional(),
    giftCardCode: z.string().max(40).optional(),
    label: z.string().max(60).optional(),
  }),
  promoCode: z.string().max(30).optional().or(z.literal("")),
});

export type OrderInput = z.infer<typeof orderSchema>;

export type PreparedOrder = {
  uid: string | null;
  items: OrderItem[];
  giftCards: { amount: number; recipientEmail: string }[];
  promo: Awaited<ReturnType<typeof findPromo>>;
  totals: ReturnType<typeof computeTotals>;
};

/**
 * Re-prices the bag on the server: client-sent prices are never trusted.
 * Checks the account isn't blocked, every item exists (and is in stock, unless `enforceStock` is off —
 * used after a customer has already paid), then applies the promo and delivery rules.
 */
export async function prepareOrder(d: OrderInput, { enforceStock = true }: { enforceStock?: boolean } = {}): Promise<{ error: Response } | { prepared: PreparedOrder }> {
  const uid = await getSessionUserId();
  const email = d.contact.email.toLowerCase();
  const blocked = await read((db) => db.users.some((u) => u.blocked && (u.id === uid || u.email.toLowerCase() === email)));
  if (blocked) return { error: fail(`We can’t take orders for this account. Please contact ${site.email} for help.`, 403) };

  const items: OrderItem[] = [];
  const giftCards: PreparedOrder["giftCards"] = [];
  const issues = await read((db) => {
    const issues: string[] = [];
    for (const l of d.lines) {
      if (l.productId === GIFT_CARD_ID) {
        const amount = Number(l.size);
        if (!GIFT_CARD_AMOUNTS.includes(amount) || !l.giftCard) {
          issues.push("Gift card amount is invalid.");
          continue;
        }
        for (let i = 0; i < l.quantity; i++) giftCards.push({ amount, recipientEmail: l.giftCard.recipientEmail });
        items.push({ productId: GIFT_CARD_ID, slug: "gift-cards", name: "Threads Wear Digital Gift Card", image: IMG.giftPattern, color: "Digital", size: `₹${amount.toLocaleString("en-IN")}`, quantity: l.quantity, unitPrice: amount, lineTotal: amount * l.quantity, sku: `TW-GC-${amount}` });
        continue;
      }
      const p = getProductById(l.productId);
      const v = p?.variants.find((x) => x.color === l.color && x.size === l.size);
      if (!p || !v) {
        issues.push("An item in your bag is no longer available.");
        continue;
      }
      const available = availableStock(db, v.sku, v.stock);
      if (enforceStock && available < l.quantity) {
        issues.push(available === 0 ? `${p.name} (${l.size}) has just sold out.` : `Only ${available} left of ${p.name} in ${l.size}.`);
        continue;
      }
      items.push({ productId: p.id, slug: p.slug, name: p.name, image: (p.colors.find((c) => c.name === l.color)?.images ?? p.images)[0], color: l.color, size: l.size, quantity: l.quantity, unitPrice: p.price, lineTotal: p.price * l.quantity, sku: v.sku });
    }
    return issues;
  });
  if (issues.length) return { error: fail(issues[0], 409) };

  const subtotal = items.reduce((a, i) => a + i.lineTotal, 0);
  const promo = await findPromo(d.promoCode);
  const giftCardOnly = items.every((i) => i.productId === GIFT_CARD_ID);
  const cod = d.payment.method === "cod";
  if (cod && (subtotal > commerce.codLimit || giftCardOnly)) return { error: fail("Cash on Delivery isn't available for this order.", 422) };
  const totals = computeTotals({ subtotal, promo, delivery: d.delivery, cod, giftCardOnly });
  return { prepared: { uid, items, giftCards, promo, totals } };
}

/**
 * Saves the order, adjusts stock, issues purchased gift cards, uses up the coupon and clears the saved cart.
 * When `gatewayOrderId` is given the whole step is idempotent on the payment reference: a repeated call
 * (double click, network retry) returns the order that already exists instead of creating a second one.
 */
export async function commitOrder(
  d: OrderInput,
  p: PreparedOrder,
  charge: Extract<PaymentResult, { ok: true }>,
  opts: { preferredId?: string; method?: string; label?: string; gatewayOrderId?: string } = {},
) {
  const now = new Date();
  const metro = /^(11|40|56|60|50|70|41|12|20)/.test(d.address.pincode);
  const etaDays = d.delivery === "express" ? 2 : metro ? 3 : 6;
  const method = opts.method ?? d.payment.method;
  const label = opts.label ?? (d.payment.label || d.payment.method.toUpperCase());

  return write((db): { order: Order; duplicate: boolean } => {
    if (opts.gatewayOrderId) {
      const existing = db.orders.find((o) => o.payment.reference === charge.reference);
      if (existing) return { order: existing, duplicate: true };
    }
    const id = opts.preferredId && !db.orders.some((o) => o.id === opts.preferredId) ? opts.preferredId : generateOrderId(db);
    const order: Order = {
      id,
      accessToken: crypto.randomBytes(12).toString("hex"),
      userId: p.uid ?? undefined,
      email: d.contact.email,
      phone: d.contact.phone,
      items: p.items,
      shippingAddress: { ...d.address, line2: d.address.line2 || undefined },
      delivery: { method: d.delivery, label: deliveryOptions[d.delivery].label, eta: deliveryOptions[d.delivery].eta },
      payment: { method, label, status: charge.status, reference: charge.reference, gatewayOrderId: opts.gatewayOrderId },
      totals: { subtotal: p.totals.subtotal, discount: p.totals.discount, shipping: p.totals.shipping, codFee: p.totals.codFee, tax: p.totals.tax, total: p.totals.total },
      promoCode: p.promo?.code,
      status: "confirmed",
      timeline: [
        { status: "placed", at: now.toISOString() },
        { status: "confirmed", at: now.toISOString(), note: charge.status === "cod" ? "Cash on Delivery confirmed" : "Payment received" },
      ],
      expectedDelivery: new Date(now.getTime() + etaDays * 864e5).toISOString(),
      createdAt: now.toISOString(),
    };

    for (const i of p.items) if (i.productId !== GIFT_CARD_ID) db.inventoryAdjustments[i.sku] = (db.inventoryAdjustments[i.sku] ?? 0) + i.quantity;
    for (const g of p.giftCards) {
      const code = `TWGC-${crypto.randomBytes(2).toString("hex").toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      db.giftCards.push({ code, balance: g.amount, initial: g.amount, recipientEmail: g.recipientEmail, createdAt: order.createdAt });
    }
    if (d.payment.method === "giftcard") {
      const gc = db.giftCards.find((g) => g.code === d.payment.giftCardCode?.trim().toUpperCase());
      if (gc) gc.balance -= p.totals.total;
    }
    if (p.promo) {
      const c = coupons(db).find((x) => x.code === p.promo!.code);
      if (c) c.used += 1;
    }
    db.orders.unshift(order);
    if (p.uid) {
      const u = db.users.find((x) => x.id === p.uid);
      if (u) {
        u.cart = { lines: [], updatedAt: order.createdAt };
        if (d.saveAddress && !u.addresses.some((a) => a.line1 === d.address.line1 && a.pincode === d.address.pincode)) {
          u.addresses.push({ id: newId("adr"), label: u.addresses.length ? "Other" : "Home", isDefault: !u.addresses.length, ...d.address, line2: d.address.line2 || undefined });
        }
      }
    }
    return { order, duplicate: false };
  });
}
