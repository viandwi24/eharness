CREATE TABLE `session_warm_tools` (
	`agent_id` text NOT NULL,
	`session_id` text NOT NULL,
	`tools` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`agent_id`, `session_id`)
);
--> statement-breakpoint
CREATE INDEX `session_warm_tools_created` ON `session_warm_tools` (`created_at`);--> statement-breakpoint
CREATE INDEX `model_calls_model` ON `model_calls` (`model_id`,`started_at`);