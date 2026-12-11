CREATE TABLE `voice_alert_devices` (
	`user_id` integer NOT NULL,
	`device_id` text NOT NULL,
	`device_token` text,
	`refresh_session_id` integer,
	`channel_ids` text NOT NULL,
	`registered_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `device_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`refresh_session_id`) REFERENCES `refresh_tokens`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `voice_alert_devices_device_token_unique` ON `voice_alert_devices` (`device_token`);