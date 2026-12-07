CREATE TABLE "DriverPurchase" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "driverId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "currentStage" "WorkflowStage" NOT NULL DEFAULT 'NEED_DECLARED',
    "stageStatus" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DriverPurchase_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DriverPurchase_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

INSERT INTO "DriverPurchase" ("driverId", "sequence", "currentStage", "stageStatus")
SELECT "id", 1, "currentStage", "stageStatus" FROM "Driver";

ALTER TABLE "StageDraft" ADD COLUMN "purchaseId" UUID;
ALTER TABLE "DriverDocument" ADD COLUMN "purchaseId" UUID;
ALTER TABLE "DriverProduct" ADD COLUMN "purchaseId" UUID;
ALTER TABLE "DriverInstallment" ADD COLUMN "purchaseId" UUID;
ALTER TABLE "AuditEvent" ADD COLUMN "purchaseId" UUID;

UPDATE "StageDraft" AS child SET "purchaseId" = purchase."id"
FROM "DriverPurchase" AS purchase WHERE purchase."driverId" = child."driverId";
UPDATE "DriverDocument" AS child SET "purchaseId" = purchase."id"
FROM "DriverPurchase" AS purchase WHERE purchase."driverId" = child."driverId";
UPDATE "DriverProduct" AS child SET "purchaseId" = purchase."id"
FROM "DriverPurchase" AS purchase WHERE purchase."driverId" = child."driverId";
UPDATE "DriverInstallment" AS child SET "purchaseId" = purchase."id"
FROM "DriverPurchase" AS purchase WHERE purchase."driverId" = child."driverId";
UPDATE "AuditEvent" AS child SET "purchaseId" = purchase."id"
FROM "DriverPurchase" AS purchase WHERE purchase."driverId" = child."driverId";

ALTER TABLE "StageDraft" ALTER COLUMN "purchaseId" SET NOT NULL;
ALTER TABLE "DriverProduct" ALTER COLUMN "purchaseId" SET NOT NULL;
ALTER TABLE "DriverInstallment" ALTER COLUMN "purchaseId" SET NOT NULL;

DROP INDEX "StageDraft_driverId_stage_key";
DROP INDEX "DriverInstallment_driverId_number_key";
CREATE UNIQUE INDEX "StageDraft_purchaseId_stage_key" ON "StageDraft"("purchaseId", "stage");
CREATE UNIQUE INDEX "DriverInstallment_purchaseId_number_key" ON "DriverInstallment"("purchaseId", "number");
CREATE UNIQUE INDEX "DriverPurchase_driverId_sequence_key" ON "DriverPurchase"("driverId", "sequence");
CREATE INDEX "DriverPurchase_driverId_currentStage_idx" ON "DriverPurchase"("driverId", "currentStage");
CREATE INDEX "DriverDocument_purchaseId_category_deletedAt_idx" ON "DriverDocument"("purchaseId", "category", "deletedAt");
CREATE INDEX "DriverProduct_purchaseId_idx" ON "DriverProduct"("purchaseId");
CREATE INDEX "DriverInstallment_purchaseId_dueAt_idx" ON "DriverInstallment"("purchaseId", "dueAt");
CREATE INDEX "AuditEvent_purchaseId_createdAt_idx" ON "AuditEvent"("purchaseId", "createdAt");

ALTER TABLE "StageDraft" ADD CONSTRAINT "StageDraft_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DriverPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DriverDocument" ADD CONSTRAINT "DriverDocument_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DriverPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DriverProduct" ADD CONSTRAINT "DriverProduct_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DriverPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DriverInstallment" ADD CONSTRAINT "DriverInstallment_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DriverPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DriverPurchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;
