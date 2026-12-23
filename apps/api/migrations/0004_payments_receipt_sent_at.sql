ALTER TABLE `payments` ADD `receipt_sent_at` text;--> statement-breakpoint
-- Payments already PAID before this column existed got their receipt inline; do not re-send.
UPDATE `payments` SET `receipt_sent_at` = `paid_at` WHERE `status` = 'PAID';
