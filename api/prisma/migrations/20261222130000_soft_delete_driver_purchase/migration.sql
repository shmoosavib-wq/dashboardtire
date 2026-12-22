ALTER TABLE "DriverPurchase" ADD COLUMN "deletedAt" TIMESTAMP(3);

CREATE INDEX "DriverPurchase_deletedAt_idx" ON "DriverPurchase"("deletedAt");
