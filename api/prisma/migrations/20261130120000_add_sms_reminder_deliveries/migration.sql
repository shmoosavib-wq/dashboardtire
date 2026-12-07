CREATE TYPE "SmsReminderType" AS ENUM ('INTENT_FOLLOW_UP', 'INSTALLMENT_DUE');
CREATE TYPE "SmsReminderStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED');

CREATE TABLE "SmsReminderDelivery" (
    "id" UUID NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "type" "SmsReminderType" NOT NULL,
    "status" "SmsReminderStatus" NOT NULL DEFAULT 'PENDING',
    "driverId" UUID NOT NULL,
    "installmentId" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsReminderDelivery_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SmsReminderDelivery_dedupeKey_key" ON "SmsReminderDelivery"("dedupeKey");
CREATE INDEX "SmsReminderDelivery_status_createdAt_idx" ON "SmsReminderDelivery"("status", "createdAt");
CREATE INDEX "SmsReminderDelivery_driverId_type_createdAt_idx" ON "SmsReminderDelivery"("driverId", "type", "createdAt");

ALTER TABLE "SmsReminderDelivery"
  ADD CONSTRAINT "SmsReminderDelivery_driverId_fkey"
  FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SmsReminderDelivery"
  ADD CONSTRAINT "SmsReminderDelivery_installmentId_fkey"
  FOREIGN KEY ("installmentId") REFERENCES "DriverInstallment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
