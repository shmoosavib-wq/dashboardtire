CREATE TABLE "SupplierPayable" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "payableTotal" BIGINT NOT NULL,
    "storeName" TEXT NOT NULL,
    "registeredById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SupplierPayable_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SupplierPayable_productId_key" ON "SupplierPayable"("productId");
CREATE INDEX "SupplierPayable_registeredById_updatedAt_idx" ON "SupplierPayable"("registeredById", "updatedAt");

ALTER TABLE "SupplierPayable"
  ADD CONSTRAINT "SupplierPayable_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "DriverProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupplierPayable"
  ADD CONSTRAINT "SupplierPayable_registeredById_fkey"
  FOREIGN KEY ("registeredById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill previously entered liabilities from the latest settlement snapshots.
INSERT INTO "SupplierPayable" ("id", "productId", "payableTotal", "storeName", "registeredById", "createdAt", "updatedAt")
SELECT DISTINCT ON ("productId") gen_random_uuid(), "productId", "payableTotalSnapshot", "storeName", "registeredById", "createdAt", CURRENT_TIMESTAMP
FROM "SupplierSettlementRecord"
ORDER BY "productId", "createdAt" DESC, "id" DESC;
