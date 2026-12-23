CREATE INDEX `otp_challenges_email_idx` ON `otp_challenges` (`email`);--> statement-breakpoint
CREATE INDEX `sessions_expires_at_idx` ON `sessions` (`expires_at`);