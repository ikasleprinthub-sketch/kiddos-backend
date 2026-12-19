-- Link with the Kiddos ERP. Only adds columns and a table; existing rows are not changed.

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "courierName" TEXT,
ADD COLUMN     "trackingNumber" TEXT;

-- CreateTable
CREATE TABLE "erp_outbox" (
    "id" SERIAL NOT NULL,
    "orderId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "erp_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "erp_outbox_sentAt_nextTryAt_idx" ON "erp_outbox"("sentAt", "nextTryAt");

-- CreateIndex
CREATE UNIQUE INDEX "erp_outbox_orderId_event_key" ON "erp_outbox"("orderId", "event");
