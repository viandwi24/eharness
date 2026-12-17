// The context window setting of an agent: presets below the model's window, the effective window
// (a custom limit never exceeds the model's) and the input cost of one call at the threshold.
// Pure, unit-tested.

export const MIN_CONTEXT_WINDOW = 16_000;
export const DEFAULT_COMPACT_AT = 65;
const PRESETS = [800_000, 500_000, 256_000, 128_000, 64_000];

/** Presets that are below the model's window (all of them when the window is unknown). */
export function windowPresets(modelWindow: number | undefined): number[] {
	return PRESETS.filter((p) => modelWindow === undefined || p < modelWindow);
}

/**
 * The window the agent works in: its own limit or, without one, the team default (Settings; null =
 * the model's whole window), never above the model's.
 */
export function effectiveWindow(modelWindow: number | undefined, custom: number | null, teamDefault: number | null = null): number | undefined {
	if (custom === null) {
		if (teamDefault === null) return modelWindow;
		return modelWindow === undefined ? teamDefault : Math.min(teamDefault, modelWindow);
	}
	return modelWindow === undefined ? custom : Math.min(custom, modelWindow);
}

/**
 * Tokens at which history is summarized: the percent of the window, and for an agent without a
 * window of its own also the team's absolute number (Settings), whichever is lower.
 */
export function summarizeAtTokens(window: number | undefined, percent: number, ownWindow: boolean, teamCap: number | null): number | undefined {
	if (window === undefined) return undefined;
	const byPercent = Math.floor((window * percent) / 100);
	return !ownWindow && teamCap !== null ? Math.min(byPercent, teamCap) : byPercent;
}

/** An error text for a custom limit that cannot be saved; undefined = fine. */
export function windowProblem(custom: number, modelWindow: number | undefined): string | undefined {
	if (!Number.isInteger(custom) || custom < MIN_CONTEXT_WINDOW) return `At least ${MIN_CONTEXT_WINDOW.toLocaleString('en-US')} tokens`;
	if (modelWindow !== undefined && custom > modelWindow) return `Above the model's window (${modelWindow.toLocaleString('en-US')} tokens)`;
	return undefined;
}

/** Input cost (USD) of one call with the context at the threshold; undefined without a price. */
export function costAtThreshold(window: number | undefined, percent: number, inputUsdPerMillion: number | undefined): number | undefined {
	if (window === undefined || inputUsdPerMillion === undefined) return undefined;
	return (window * (percent / 100) * inputUsdPerMillion) / 1_000_000;
}
