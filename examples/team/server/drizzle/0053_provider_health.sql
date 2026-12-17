CREATE TABLE `provider_health` (
	`profile_id` text PRIMARY KEY NOT NULL,
	`last_ok_at` integer,
	`last_fail_at` integer,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`last_error_kind` text,
	`failing_since` integer,
	`probe_failures` integer DEFAULT 0 NOT NULL,
	`last_probe_at` integer,
	`next_probe_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `provider_pauses` (
	`routine_id` text NOT NULL,
	`paused_at` integer NOT NULL,
	`profile_id` text NOT NULL,
	`kind` text NOT NULL,
	`resumed_at` integer,
	`reminded_day` text,
	PRIMARY KEY(`routine_id`, `paused_at`)
);
--> statement-breakpoint
CREATE INDEX `provider_pauses_open` ON `provider_pauses` (`resumed_at`);