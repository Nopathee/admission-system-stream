ALTER TABLE `payments` ADD `cancelled_at` text;--> statement-breakpoint
CREATE INDEX `payments_application_id_idx` ON `payments` (`application_id`);