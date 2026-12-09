/*
  Warnings:

  - Added the required column `disasterId` to the `Reunion` table without a default value. This is not possible if the table is not empty.
  - Added the required column `how` to the `Reunion` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "CloseReason" AS ENUM ('REUNITED', 'DECEASED', 'WITHDRAWN_BY_OWNER', 'EXPIRED', 'DELETED');

-- CreateEnum
CREATE TYPE "ReunionHow" AS ENUM ('THROUGH_MATCH', 'ANOTHER_WAY');

-- AlterTable
ALTER TABLE "FoundReport" ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closedReason" "CloseReason";

-- AlterTable
ALTER TABLE "LostReport" ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closedReason" "CloseReason";

-- AlterTable
ALTER TABLE "Reunion" ADD COLUMN     "disasterId" TEXT NOT NULL,
ADD COLUMN     "how" "ReunionHow" NOT NULL,
ALTER COLUMN "foundReportId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "Reunion_disasterId_idx" ON "Reunion"("disasterId");

-- AddForeignKey
ALTER TABLE "Reunion" ADD CONSTRAINT "Reunion_disasterId_fkey" FOREIGN KEY ("disasterId") REFERENCES "Disaster"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Written by hand (Prisma cannot express check constraints).
-- A report is OPEN exactly when it has no close reason and no close time. A closed report
-- always says why and when.
ALTER TABLE "LostReport" ADD CONSTRAINT "LostReport_closed_check" CHECK (
  ("status" = 'OPEN') = ("closedReason" IS NULL AND "closedAt" IS NULL)
  AND ("closedReason" IS NULL) = ("closedAt" IS NULL)
);
ALTER TABLE "FoundReport" ADD CONSTRAINT "FoundReport_closed_check" CHECK (
  ("status" = 'OPEN') = ("closedReason" IS NULL AND "closedAt" IS NULL)
  AND ("closedReason" IS NULL) = ("closedAt" IS NULL)
);

-- A reunion came through a match exactly when it is linked to a found report.
ALTER TABLE "Reunion" ADD CONSTRAINT "Reunion_how_check" CHECK (
  ("how" = 'THROUGH_MATCH') = ("foundReportId" IS NOT NULL)
);
