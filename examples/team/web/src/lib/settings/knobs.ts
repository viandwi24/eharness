// The numeric product knobs of Settings (limits, reliability, retention), as data: the page renders
// them from this table and the same table parses and validates what was typed. The ranges mirror
// the server's `checkSettingsPatch`. Pure, unit-tested.
export type KnobKey =
	| 'toolWarmDays'
	| 'stuckRunMinutes'
	| 'agentFailureAlarmCount'
	| 'providerDownMinutes'
	| 'connectorHealthTtlMs'
	| 'connectorProbeRetryMs'
	| 'longRunMaxCostUsd'
	| 'longRunMaxHours'
	| 'longRunChunkSteps'
	| 'contextCap'
	| 'defaultContextWindow'
	| 'summarizeAtTokens'
	| 'mcpListTtlMinutes'
	| 'memoryFlushMinTokens'
	| 'logBodyMaxKb'
	| 'heartbeatContextWindow'
	| 'heartbeatBackoffMaxMinutes'
	| 'heartbeatBackoffAfter'
	| 'supervisorReshowHours'
	| 'maxRepeatingReminders'
	| 'tableMaxRows'
	| 'tablesMaxMb'
	| 'scriptConcurrency'
	| 'scriptRunsPerScript'
	| 'scriptRunsRetentionDays'
	| 'scriptCopiesRetentionDays'
	| 'eventsRetentionHours'
	| 'eventsMaxRows'
	| 'logMaxRows'
	| 'logRetentionDays'
	| 'logBodyHours'
	| 'mediaRetentionDays'
	| 'routineRunsRetentionDays'
	| 'tasksRetentionDays'
	| 'libraryHistoryRetentionDays';

export type Knob = {
	key: KnobKey;
	label: string;
	description: string;
	min: number;
	max: number;
	integer: boolean;
	/** Empty means null (no limit / off) instead of an error. */
	nullable?: boolean;
	/** The API holds `value * scale` of what the field shows (the field shows seconds, the API milliseconds). */
	scale?: number;
	unit?: string;
	placeholder?: string;
};

export type KnobGroup = { id: 'reliability' | 'limits' | 'retention'; title: string; description: string; knobs: Knob[] };

export const KNOB_GROUPS: KnobGroup[] = [
	{
		id: 'reliability',
		title: 'Reliability',
		description: 'How the server notices and reacts to things that stopped working.',
		knobs: [
			{ key: 'stuckRunMinutes', label: 'Stuck run limit', unit: 'minutes', min: 5, max: 1440, integer: true, description: 'A program, routine or queued run with no activity for this long is stopped and raises an alarm. It is never run again by itself.' },
			{ key: 'agentFailureAlarmCount', label: 'Failing agent alarm', unit: 'calls in a row', min: 1, max: 1000, integer: true, description: 'An agent whose model calls (chat, channel, heartbeat, any session) fail this many times in a row raises an alarm. It clears when a call succeeds.' },
			{ key: 'providerDownMinutes', label: 'Provider down alarm', unit: 'minutes', min: 1, max: 1440, integer: true, description: 'A provider profile that has been failing for this long raises an alarm that names the agents on it. It clears when calls work again; routines paused by the provider resume by themselves.' },
			{ key: 'connectorHealthTtlMs', label: 'Connector check interval', unit: 'seconds', scale: 1000, min: 0, max: 86400, integer: true, nullable: true, placeholder: 'Off', description: 'A custom connector is re-checked in the background when its last check is older than this. 0 checks on every listing; empty never checks.' },
			{ key: 'connectorProbeRetryMs', label: 'Connector retry delay', unit: 'seconds', scale: 1000, min: 0, max: 60, integer: false, description: 'A failed check of a connected server is retried once after this long before the connection counts as down (a dropped socket is not an outage).' }
		]
	},
	{
		id: 'limits',
		title: 'Limits',
		description: 'Caps on background work and on what one person or agent can pile up.',
		knobs: [
			{ key: 'longRunMaxCostUsd', label: 'Background job cost limit', unit: 'USD', min: 0, max: 100000, integer: false, description: 'A background worker job stops when its estimated cost reaches this. 0 means no limit.' },
			{ key: 'longRunMaxHours', label: 'Background job time limit', unit: 'hours', min: 0, max: 8760, integer: false, description: 'A background worker job stops this long after it started. 0 means no limit.' },
			{ key: 'longRunChunkSteps', label: 'Steps per background chunk', min: 10, max: 500, integer: true, description: 'A background job runs in chunks of this many steps, checking its limits between them.' },
			{ key: 'maxRepeatingReminders', label: 'Repeating reminders per person', min: 0, max: 1000, integer: true, description: 'Most active repeating reminders one person may have in a chat. 0 means no limit.' },
			{ key: 'tableMaxRows', label: 'Rows per table', min: 100, max: 50000000, integer: true, description: 'Most rows one table may hold; a write past it is refused with a message.' },
			{ key: 'tablesMaxMb', label: 'Size of all tables', unit: 'MB', min: 1, max: 1000000, integer: true, description: 'Most row data across every table; a write past it is refused with a message.' },
			{ key: 'scriptConcurrency', label: 'Scripts running at once', min: 1, max: 32, integer: true, description: 'Most script runs at the same time across all scripts; more wait their turn.' },
			{ key: 'heartbeatContextWindow', label: 'Heartbeat context window', unit: 'tokens', min: 16000, max: 10000000, integer: true, description: "The working window of every heartbeat session, separate from the chat window and never above the model's. A beat never works in more than 64,000 tokens: a larger value is treated as 64,000, because a bigger window only made every summary read more. A beat is summarized once, when it ends." },
			{ key: 'heartbeatBackoffMaxMinutes', label: 'Heartbeat longest gap', unit: 'minutes', min: 0, max: 1440, integer: true, description: "While beats find nothing the gap between model calls doubles, up to this. New messages, a new finding or an edit of the checklist bring it back to the agent's own interval. 0 never backs off. A beat that is skipped says why on the Heartbeat tab." },
			{ key: 'heartbeatBackoffAfter', label: 'Quiet beats before backing off', unit: 'beats in a row', min: 1, max: 100, integer: true, description: 'Skipped or empty beats in a row before the gap doubles.' },
			{ key: 'supervisorReshowHours', label: 'Supervisor repeats an item after', unit: 'hours', min: 1, max: 2160, integer: true, description: "The supervisor shows an unchanged finding about the agent's own work to a beat again only after this long. A changed one is shown at once." },
			{ key: 'defaultContextWindow', label: 'Default context window', unit: 'tokens', min: 16000, max: 10000000, integer: true, nullable: true, placeholder: "Model's whole window", description: "The window of an agent that sets none of its own (never above its model's). Every model call re-reads the whole chat, so a window of 160,000 costs far less than a 400,000 or 1,000,000 one; an agent can still pick a larger window in its own settings. Empty follows each agent's model (the old behaviour). Agents with a window of their own keep it." },
			{ key: 'summarizeAtTokens', label: 'Summarize at (default window)', unit: 'tokens', min: 16000, max: 10000000, integer: true, nullable: true, placeholder: 'Percent only', description: "Older messages are summarized when the chat reaches the lower of this and the agent's percent of its window. Applies to agents that use the default window; 104,000 is 65% of 160,000. Empty uses the percent alone." },
			{ key: 'memoryFlushMinTokens', label: 'Memory save before a summary: minimum', unit: 'tokens', min: 0, max: 1000000, integer: true, description: 'Before a chat is summarized the agent gets one call to save what matters to memory (it reads the whole chat). It is skipped when nobody spoke in the part being summarized, when the agent saved after the last person message, or when less than this is being summarized. 0 removes the size rule.' },
			{ key: 'mcpListTtlMinutes', label: 'Remote tool list reuse', unit: 'minutes', min: 0, max: 1440, integer: true, description: "A chat asks each connected remote server for its tool list at most this often (a new tool shows up within this time). 0 asks on every message, which can add seconds per server and changes the tool list, and so re-reads the chat at full price, whenever a server changes." },
			{ key: 'contextCap', label: 'Context window ceiling (deprecated)', unit: 'tokens', min: 16000, max: 10000000, integer: true, nullable: true, placeholder: 'None', description: "A global ceiling on every agent's context window. Leave empty: the window follows each agent's model, and an agent can set its own smaller limit." }
		]
	},
	{
		id: 'retention',
		title: 'Data retention',
		description: 'How long the server keeps logs and finished work. Pruned every 10 minutes.',
		knobs: [
			{ key: 'eventsRetentionHours', label: 'Events feed age', unit: 'hours', min: 0, max: 87600, integer: true, description: '0 keeps by row count only.' },
			{ key: 'eventsMaxRows', label: 'Events feed rows', min: 1000, max: 100000000, integer: true, description: 'Most rows kept in the events feed.' },
			{ key: 'logMaxRows', label: 'Model call log rows', min: 100, max: 10000000, integer: true, description: 'Most calls kept on the Logs page.' },
			{ key: 'logRetentionDays', label: 'Model call log age', unit: 'days', min: 1, max: 3650, integer: false, description: 'Calls older than this are removed.' },
			{ key: 'logBodyMaxKb', label: 'Largest prompt kept', unit: 'KB', min: 0, max: 1000000, integer: true, description: 'A model call whose request is larger than this keeps tokens, cost and timing only, never the full prompt. 0 keeps every prompt for the time above.' },
			{ key: 'logBodyHours', label: 'Full prompts kept', unit: 'hours', min: 0, max: 8760, integer: false, description: 'The whole request and response of a model call (about 0.5 MB each) are kept this long for debugging; older calls keep tokens, cost and timing only.' },
			{ key: 'mediaRetentionDays', label: 'Screenshots and tool media', unit: 'days', min: 0, max: 36500, integer: true, description: '0 keeps them. A chat that still shows a removed one shows "expired".' },
			{ key: 'routineRunsRetentionDays', label: 'Finished routine runs', unit: 'days', min: 0, max: 36500, integer: true, description: '0 keeps them.' },
			{ key: 'scriptRunsRetentionDays', label: 'Script run traces', unit: 'days', min: 0, max: 36500, integer: true, description: '0 keeps them (up to the per-script count).' },
			{ key: 'scriptCopiesRetentionDays', label: 'Script copy records', unit: 'days', min: 0, max: 36500, integer: true, description: 'What scripts copied where; replies and edits to a copy older than this no longer find their source. 0 keeps them.' },
			{ key: 'scriptRunsPerScript', label: 'Script run traces per script', min: 10, max: 100000, integer: true, description: 'The newest traces kept for each script.' },
			{ key: 'tasksRetentionDays', label: 'Finished tasks', unit: 'days', min: 0, max: 36500, integer: true, description: '0 keeps them.' },
			{ key: 'libraryHistoryRetentionDays', label: 'Library history', unit: 'days', min: 0, max: 36500, integer: true, description: '0 keeps it.' }
		]
	}
];

/** Knobs the General section shows next to their related field (not in a group). */
export const GENERAL_KNOBS: Knob[] = [
	{ key: 'toolWarmDays', label: 'Load tools used recently up front', unit: 'days', min: 0, max: 365, integer: true, description: 'A tool an agent called in the last few days is in its tool list from the start of a chat, instead of being found with tool search. Finding a tool changes the tool list and makes the model re-read the whole chat at full price. 0 turns this off.' }
];

export const ALL_KNOBS: Knob[] = [...GENERAL_KNOBS, ...KNOB_GROUPS.flatMap((g) => g.knobs)];

/** The text a field shows for a stored value. */
export function knobText(k: Knob, value: number | null): string {
	if (value === null) return '';
	return String(k.scale ? value / k.scale : value);
}

/** Parse what was typed: the API value, or an error text. */
export function parseKnob(k: Knob, raw: string | number | null): { ok: true; value: number | null } | { ok: false; error: string } {
	const text = String(raw ?? '').trim();
	if (text === '') return k.nullable ? { ok: true, value: null } : { ok: false, error: 'Enter a number' };
	const n = Number(text);
	const range = `from ${k.min} to ${k.max}`;
	if (!Number.isFinite(n) || n < k.min || n > k.max) return { ok: false, error: `Enter a number ${range}` };
	if (k.integer && !Number.isInteger(n)) return { ok: false, error: `Enter a whole number ${range}` };
	const value = k.scale ? Math.round(n * k.scale) : n;
	return { ok: true, value };
}

/** The changed knobs as an API patch, or the errors keyed by field. `current` holds the stored values. */
export function knobPatch(texts: Record<string, string | number | null>, current: Record<string, number | null>): { ok: true; patch: Record<string, number | null> } | { ok: false; errors: Record<string, string> } {
	const patch: Record<string, number | null> = {};
	const errors: Record<string, string> = {};
	for (const k of ALL_KNOBS) {
		if (!(k.key in current)) continue;
		const r = parseKnob(k, texts[k.key] ?? null);
		if (!r.ok) errors[k.key] = r.error;
		else if (r.value !== current[k.key]) patch[k.key] = r.value;
	}
	return Object.keys(errors).length ? { ok: false, errors } : { ok: true, patch };
}
