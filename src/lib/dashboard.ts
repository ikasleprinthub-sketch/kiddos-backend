import { prisma } from "@/lib/prisma";

/** The numbers of the admin dashboard, also shown in the ERP. */
export async function dashboardData() {
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

  const [
    totalOrders,
    monthOrders,
    lastMonthOrders,
    totalCustomers,
    newCustomers,
    totalProducts,
    lowStockProducts,
    totalRevenue,
    monthRevenue,
    lastMonthRevenue,
    recentOrders,
    topProducts,
    ordersByStatus,
  ] = await Promise.all([
    prisma.order.count(),
    prisma.order.count({ where: { createdAt: { gte: startOfMonth } } }),
    prisma.order.count({ where: { createdAt: { gte: startOfLastMonth, lt: startOfMonth } } }),
    prisma.user.count({ where: { role: "USER" } }),
    prisma.user.count({ where: { role: "USER", createdAt: { gte: startOfMonth } } }),
    prisma.product.count({ where: { isActive: true } }),
    prisma.product.count({ where: { isActive: true, stock: { lte: 10 } } }),
    prisma.order.aggregate({
      _sum: { total: true },
      where: { paymentStatus: "PAID" },
    }),
    prisma.order.aggregate({
      _sum: { total: true },
      where: { paymentStatus: "PAID", createdAt: { gte: startOfMonth } },
    }),
    prisma.order.aggregate({
      _sum: { total: true },
      where: { paymentStatus: "PAID", createdAt: { gte: startOfLastMonth, lt: startOfMonth } },
    }),
    prisma.order.findMany({
      take: 10,
      orderBy: { createdAt: "desc" },
      include: {
        user: { select: { id: true, name: true, email: true } },
        items: { include: { product: { select: { name: true } } } },
      },
    }),
    prisma.orderItem.groupBy({
      by: ["productId"],
      _sum: { quantity: true },
      orderBy: { _sum: { quantity: "desc" } },
      take: 5,
    }),
    prisma.order.groupBy({
      by: ["status"],
      _count: { id: true },
    }),
  ]);

  const productIds = topProducts.map((p) => p.productId);
  const productDetails = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, name: true, price: true, images: { where: { isPrimary: true }, take: 1 } },
  });

  const topProductsWithDetails = topProducts.map((tp) => {
    const detail = productDetails.find((p) => p.id === tp.productId);
    return { ...detail, totalSold: tp._sum.quantity };
  });

  const thisMonthRev = Number(monthRevenue._sum.total || 0);
  const prevMonthRev = Number(lastMonthRevenue._sum.total || 0);
  const revenueGrowth =
    prevMonthRev > 0
      ? (((thisMonthRev - prevMonthRev) / prevMonthRev) * 100).toFixed(1)
      : "0";

  return {
    stats: {
      totalOrders,
      monthOrders,
      orderGrowth: monthOrders - lastMonthOrders,
      totalCustomers,
      newCustomers,
      totalProducts,
      lowStockProducts,
      totalRevenue: Number(totalRevenue._sum.total || 0).toFixed(2),
      monthRevenue: Number(monthRevenue._sum.total || 0).toFixed(2),
      revenueGrowth,
    },
    recentOrders,
    topProducts: topProductsWithDetails,
    ordersByStatus,
  };
}
