-- Operator alerts: when a job became ours to buy, and which alerts went out.
--
-- Additive only: three nullable columns on fulfillments.
ALTER TABLE "fulfillments"
  ADD COLUMN "ready_at" TIMESTAMP(3),
  ADD COLUMN "ready_alerted_at" TIMESTAMP(3),
  ADD COLUMN "late_alerted_at" TIMESTAMP(3);

-- Jobs already waiting keep their place in the queue. They are stamped as
-- alerted so that switching alerts on does not announce old orders as new.
UPDATE "fulfillments"
SET "ready_at" = "updated_at",
    "ready_alerted_at" = "updated_at",
    "late_alerted_at" = "updated_at"
WHERE "status" = 'READY';
