import { NextRequest, NextResponse } from "next/server";
import { applyErpStatus, applyErpStock, erpConnected, erpOrderItems, isFromErp } from "@/lib/erp";
import { dashboardData } from "@/lib/dashboard";
import { cancelOrder } from "@/lib/orders";
import { prisma } from "@/lib/prisma";

/** Messages from the ERP. There is no login here: every message must carry a valid signature (see lib/erp.ts). */
export async function POST(request: NextRequest) {
  if (!erpConnected()) return NextResponse.json({ message: "The ERP is not connected" }, { status: 503 });
  const raw = await request.text();
  if (!isFromErp(request.headers.get("x-kiddos-timestamp"), request.headers.get("x-kiddos-signature"), raw)) {
    return NextResponse.json({ message: "Invalid signature" }, { status: 401 });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ message: "Invalid request" }, { status: 400 });
  }

  switch (body?.event) {
    case "PING":
      return NextResponse.json({ ok: true });
    case "DASHBOARD":
      return NextResponse.json({ ok: true, ...(await dashboardData()) });
    case "STATUS": {
      const result = await applyErpStatus(body);
      return NextResponse.json(result.body, { status: result.status });
    }
    case "ITEMS": {
      const result = await erpOrderItems(body.orderId);
      return NextResponse.json(result.body, { status: result.status });
    }
    case "STOCK": {
      const result = await applyErpStock(body.stock, body.full);
      return NextResponse.json(result.body, { status: result.status });
    }
    case "CANCEL": {
      // Refund, restock and coupon go through the same flow as every other cancel
      const orderId = String(body.orderId || "");
      const result = await cancelOrder(orderId, { allowed: ["PENDING", "CONFIRMED", "PROCESSING"] });
      if (result.ok) return NextResponse.json({ ok: true });
      const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, paymentStatus: true } });
      const alreadyDone = order?.status === "CANCELLED" || (order?.status === "REFUNDED" && order.paymentStatus === "REFUNDED");
      return alreadyDone ? NextResponse.json({ ok: true }) : NextResponse.json({ message: result.message }, { status: result.status });
    }
    default:
      return NextResponse.json({ message: "Unknown event" }, { status: 400 });
  }
}
