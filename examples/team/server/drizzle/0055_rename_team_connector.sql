-- The built-in connector `team` is now the generic `agents` (library connector id).
-- Rename stored connection ids and per-agent enablement; rows whose new key already exists are dropped.
UPDATE OR IGNORE `agent_connectors` SET `connection_id` = 'builtin:agents' || substr(`connection_id`, length('builtin:team') + 1) WHERE `connection_id` = 'builtin:team' OR `connection_id` LIKE 'builtin:team:%';--> statement-breakpoint
DELETE FROM `agent_connectors` WHERE `connection_id` = 'builtin:team' OR `connection_id` LIKE 'builtin:team:%';--> statement-breakpoint
UPDATE OR IGNORE `config_profiles` SET `id` = 'builtin:agents' || substr(`id`, length('builtin:team') + 1), `definition_id` = CASE WHEN `definition_id` = 'builtin:team' THEN 'builtin:agents' WHEN `definition_id` = 'team' THEN 'agents' ELSE `definition_id` END WHERE `id` = 'builtin:team' OR `id` LIKE 'builtin:team:%';--> statement-breakpoint
DELETE FROM `config_profiles` WHERE `id` = 'builtin:team' OR `id` LIKE 'builtin:team:%';
