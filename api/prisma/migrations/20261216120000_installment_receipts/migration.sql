ALTER TYPE "DocumentCategory" ADD VALUE 'INSTALLMENT_RECEIPT';

ALTER TABLE "DriverDocument" ADD COLUMN "installmentId" UUID;

CREATE INDEX "DriverDocument_installmentId_deletedAt_idx" ON "DriverDocument"("installmentId", "deletedAt");

ALTER TABLE "DriverDocument"
ADD CONSTRAINT "DriverDocument_installmentId_fkey"
FOREIGN KEY ("installmentId") REFERENCES "DriverInstallment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
