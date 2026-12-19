import { prisma } from "@/lib/prisma";
import { hmacSha256Hex, safeEqualHex } from "@/lib/checkout";

/**
 * Link with the Kiddos ERP. The ERP holds the real stock and does the packing and shipping; this site takes
 * the order and the payment. Both servers hold the same secret and sign every message with it.
 *
 * Without ERP_URL and ERP_LINK_SECRET nothing here runs and the site works on its own, as before.
 */
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const MAX_AGE_MS = 5 * 60_000;
const RETRY_EVERY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 10 * 60_000;

const erpUrl = () => (process.env.ERP_URL || "").trim().replace(/\/+$/, "");
const linkSecret = () => {
  const secret = (process.env.ERP_LINK_SECRET || "").trim();
  return secret.length >= 32 ? secret : "";
};
export const erpConnected = () => Boolean(erpUrl() && linkSecret());

export function isFromErp(timestamp: string | null, signature: string | null, body: string): boolean {
  if (!linkSecret() || !timestamp || !signature) return false;
  if (!(Math.abs(Date.now() - Number(timestamp)) <= MAX_AGE_MS)) return false;
  return safeEqualHex(signature, hmacSha256Hex(linkSecret(), `${timestamp}.${body}`));
}

async function callErp(event: Record<string, unknown>) {
  const body = JSON.stringify(event);
  const timestamp = String(Date.now());
  const res = await fetch(`${erpUrl()}/api/store/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-kiddos-timestamp": timestamp,
      "x-kiddos-signature": hmacSha256Hex(linkSecret(), `${timestamp}.${body}`),
    },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const reply = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(reply.error || `The ERP answered with error ${res.status}`);
  }
}

// ---------------------------------------------------------------------------
// To the ERP: saved in the same transaction as the order, so nothing is lost while the ERP is down
// ---------------------------------------------------------------------------

export async function queueOrderForErp(tx: Tx, orderId: string) {
  if (erpConnected()) await tx.erpOutbox.create({ data: { orderId, event: "ORDER" } });
}

/** True when the ERP was told about this order, so the ERP is the one to pack, ship and count its stock. */
export async function isErpOrder(orderId: string, db: Pick<Tx, "erpOutbox"> = prisma): Promise<boolean> {
  return (await db.erpOutbox.count({ where: { orderId, event: "ORDER" } })) > 0;
}

export async function queueCancelForErp(tx: Tx, orderId: string) {
  if (await isErpOrder(orderId, tx)) {
    await tx.erpOutbox.upsert({ where: { orderId_event: { orderId, event: "CANCEL" } }, create: { orderId, event: "CANCEL" }, update: {} });
  }
}

async function orderPayload(orderId: string) {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      user: { select: { name: true, phone: true, email: true } },
      items: { include: { product: { select: { name: true, sku: true } }, variant: { select: { weight: true, unit: true, sku: true } } } },
    },
  });
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    createdAt: order.createdAt,
    customer: order.user,
    address: order.shippingAddress,
    subtotal: Number(order.subtotal),
    discount: Number(order.discount),
    deliveryFee: Number(order.deliveryFee),
    total: Number(order.total),
    paymentRef: order.razorpayPaymentId,
    notes: order.notes,
    items: order.items.map((item) => ({
      id: item.id,
      sku: (item.variantId ? item.variant?.sku : item.product.sku)?.trim() || null,
      name: [item.product.name, sizeOf(item.variant)].filter(Boolean).join(" - ") || "Item",
      quantity: item.quantity,
      unitPrice: Number(item.price),
    })),
  };
}

let sending = false;

/** Sends what the ERP has not confirmed yet, oldest first. The ERP ignores an order it already has. */
export async function sendToErp() {
  if (!erpConnected() || sending) return;
  sending = true;
  try {
    const waiting = await prisma.erpOutbox.findMany({
      where: { sentAt: null, nextTryAt: { lte: new Date() } },
      orderBy: { id: "asc" },
      take: 50,
    });
    for (const row of waiting) {
      try {
        await callErp(row.event === "ORDER" ? { event: "ORDER", order: await orderPayload(row.orderId) } : { event: "CANCEL", orderId: row.orderId });
        await prisma.erpOutbox.update({ where: { id: row.id }, data: { sentAt: new Date(), lastError: null } });
      } catch (err) {
        const delay = Math.min(MAX_RETRY_DELAY_MS, 10_000 * 2 ** Math.min(row.attempts, 10));
        const lastError = (err as Error).message.slice(0, 300);
        console.error(`[erp] ${row.event} for order ${row.orderId} not sent: ${lastError}`);
        await prisma.erpOutbox.update({
          where: { id: row.id },
          data: { attempts: { increment: 1 }, nextTryAt: new Date(Date.now() + delay), lastError },
        });
      }
    }
  } catch (err) {
    console.error("[erp] sending failed:", (err as Error).message);
  } finally {
    sending = false;
  }
}

/** Retries in the background for as long as the server runs (started from src/instrumentation.ts). */
export function startErpSender() {
  const g = globalThis as unknown as { erpSender?: ReturnType<typeof setInterval> };
  if (!erpConnected() || g.erpSender) return;
  g.erpSender = setInterval(() => void sendToErp(), RETRY_EVERY_MS);
  g.erpSender.unref?.();
}

// ---------------------------------------------------------------------------
// From the ERP
// ---------------------------------------------------------------------------

const FLOW = ["PENDING", "CONFIRMED", "PROCESSING", "SHIPPED", "DELIVERED"] as const;
type Reply = { status: number; body: Record<string, unknown> };
const sizeOf = (v: { weight: unknown; unit: string | null } | null) => (v?.weight != null ? `${Number(v.weight)} ${v.unit ?? ""}`.trim() : "");
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : undefined);

/** Moves an order forward. 410 tells the ERP that the order was cancelled here. */
export async function applyErpStatus(input: { orderId?: unknown; status?: unknown; courierName?: unknown; trackingNumber?: unknown }): Promise<Reply> {
  const to = FLOW.indexOf(input.status as (typeof FLOW)[number]);
  if (to < FLOW.indexOf("PROCESSING")) return { status: 400, body: { message: "Unknown status" } };
  const order = await prisma.order.findUnique({ where: { id: String(input.orderId || "") } });
  if (!order) return { status: 404, body: { message: "Order not found on the website" } };
  if (order.status === "REFUNDED" && order.paymentStatus === "PAID") {
    return { status: 409, body: { message: "This order is being cancelled on the website right now. Try again in a minute." } };
  }
  const from = FLOW.indexOf(order.status as (typeof FLOW)[number]);
  if (from === -1) return { status: 410, body: { message: "This order was cancelled on the website" } };
  const updated = await prisma.order.updateMany({
    where: { id: order.id, status: order.status },
    data: { status: FLOW[Math.max(from, to)], courierName: text(input.courierName), trackingNumber: text(input.trackingNumber) },
  });
  if (updated.count !== 1) return { status: 409, body: { message: "The order was changed on the website at the same moment. Please try again." } };
  return { status: 200, body: { ok: true } };
}

/** The SKUs of an order as they are now, after a correction in the product page. */
export async function erpOrderItems(orderId: unknown): Promise<Reply> {
  const order = await prisma.order.findUnique({ where: { id: String(orderId || "") }, select: { id: true } });
  if (!order) return { status: 404, body: { message: "Order not found on the website" } };
  const { items } = await orderPayload(order.id);
  return { status: 200, body: { ok: true, items: items.map(({ id, sku }) => ({ id, sku })) } };
}

/**
 * Sets the stock to what the ERP can still sell. Orders the ERP has not received yet are taken off, because
 * the ERP's number doesn't know about them. With `full`, answers which active products are not linked.
 */
export async function applyErpStock(stock: unknown, full: unknown): Promise<Reply> {
  if (!Array.isArray(stock) || stock.length > 20_000) return { status: 400, body: { message: "Invalid stock list" } };
  const rows = stock as { sku?: unknown; quantity?: unknown }[];
  for (const { sku, quantity } of rows) {
    if (typeof sku !== "string" || !sku || !Number.isInteger(quantity) || (quantity as number) < 0) {
      return { status: 400, body: { message: "Invalid stock list" } };
    }
  }

  const [products, variants] = await Promise.all([
    prisma.product.findMany({ select: { id: true, name: true, sku: true, isActive: true, _count: { select: { variants: true } } } }),
    prisma.productVariant.findMany({ select: { id: true, weight: true, unit: true, sku: true, isActive: true, product: { select: { name: true, isActive: true } } } }),
  ]);
  const productOf = new Map(products.filter((p) => p.sku).map((p) => [p.sku!.trim(), p.id]));
  const variantOf = new Map(variants.filter((v) => v.sku).map((v) => [v.sku!.trim(), v.id]));

  for (const row of rows) {
    const sku = (row.sku as string).trim();
    const productId = productOf.get(sku);
    const variantId = variantOf.get(sku);
    if (!productId && !variantId) continue;
    await prisma.$transaction(async (tx) => {
      // Locked first: a checkout taking this stock right now is either finished (and counted below) or waits
      if (productId) await tx.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${productId} FOR UPDATE`;
      if (variantId) await tx.$queryRaw`SELECT "id" FROM "product_variants" WHERE "id" = ${variantId} FOR UPDATE`;
      const unsent = (await tx.erpOutbox.findMany({ where: { event: "ORDER", sentAt: null }, select: { orderId: true } })).map((r) => r.orderId);
      const waiting = async (where: { variantId: string } | { productId: string; variantId: null }) =>
        unsent.length === 0
          ? 0
          : (await tx.orderItem.aggregate({
              _sum: { quantity: true },
              where: { ...where, orderId: { in: unsent }, order: { status: { notIn: ["CANCELLED", "REFUNDED"] } } },
            }))._sum.quantity ?? 0;
      const quantity = row.quantity as number;
      if (productId) {
        const left = Math.max(0, quantity - (await waiting({ productId, variantId: null })));
        await tx.product.updateMany({ where: { id: productId, stock: { not: left } }, data: { stock: left } });
      }
      if (variantId) {
        const left = Math.max(0, quantity - (await waiting({ variantId })));
        await tx.productVariant.updateMany({ where: { id: variantId, stock: { not: left } }, data: { stock: left } });
      }
    });
  }
  if (!full) return { status: 200, body: { ok: true } };

  const known = new Set(rows.map((r) => (r.sku as string).trim()));
  const missing = (sku: string | null) => !sku?.trim() || !known.has(sku.trim());
  const unlinked = [
    ...products.filter((p) => p.isActive && p._count.variants === 0 && missing(p.sku)).map((p) => `${p.name} (${p.sku?.trim() || "no SKU"})`),
    ...variants.filter((v) => v.isActive && v.product.isActive && missing(v.sku)).map((v) => `${v.product.name} - ${sizeOf(v) || "size"} (${v.sku?.trim() || "no SKU"})`),
  ];
  return { status: 200, body: { ok: true, unlinked: unlinked.slice(0, 200) } };
}
