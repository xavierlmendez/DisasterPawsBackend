-- Day 9: a coordinator can ask one side of a match suggestion for more information.
--
-- An info request is made by a NEEDS_INFO decision, in the same transaction, and reaches one side
-- only: the owner (by her lost report's link) or the holder (by the found report's link). The
-- question is one of a few set questions whose wording is fixed in src/info-requests/questions.ts.
-- No report id is stored: the side and the suggestion give the report.

-- CreateEnum
CREATE TYPE "ReportSide" AS ENUM ('OWNER', 'HOLDER');

-- CreateEnum
CREATE TYPE "InfoQuestion" AS ENUM ('MARKINGS', 'COLLAR', 'DESCRIPTION', 'WHEN_WHERE');

-- CreateTable
CREATE TABLE "InfoRequest" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decisionId" TEXT NOT NULL,
    "suggestionId" TEXT NOT NULL,
    "side" "ReportSide" NOT NULL,
    "question" "InfoQuestion" NOT NULL,
    "answer" TEXT,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "InfoRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InfoRequest_decisionId_key" ON "InfoRequest"("decisionId");

-- CreateIndex
CREATE INDEX "InfoRequest_suggestionId_side_idx" ON "InfoRequest"("suggestionId", "side");

-- AddForeignKey
ALTER TABLE "InfoRequest" ADD CONSTRAINT "InfoRequest_decisionId_fkey" FOREIGN KEY ("decisionId") REFERENCES "Decision"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InfoRequest" ADD CONSTRAINT "InfoRequest_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "MatchSuggestion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Written by hand (Prisma cannot express these).
-- An answer and the time it arrived are set together, or neither is.
ALTER TABLE "InfoRequest" ADD CONSTRAINT "InfoRequest_answered_check" CHECK (
  ("answer" IS NULL) = ("answeredAt" IS NULL)
);

-- One open request per side per suggestion. The code refuses a second ask with 409 request_open;
-- this index holds the rule even if two asks race.
CREATE UNIQUE INDEX "InfoRequest_one_open_per_side" ON "InfoRequest"("suggestionId", "side")
  WHERE "answeredAt" IS NULL;
