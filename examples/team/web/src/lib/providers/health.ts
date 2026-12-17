// Health of provider profiles as the pages show it (`GET /providers/health`). Pure.
import type { components } from '../api/schema';
import type { BadgeVariant } from '../config/status';

export type ProviderHealth = components['schemas']['ProviderHealth'];
export type HealthState = ProviderHealth['state'];

export const HEALTH_BADGE: Record<HealthState, { label: string; variant: BadgeVariant }> = {
	ok: { label: 'Healthy', variant: 'success' },
	degraded: { label: 'Degraded', variant: 'warning' },
	down: { label: 'Down', variant: 'destructive' },
	unknown: { label: 'No calls yet', variant: 'secondary' }
};

/** Dot colour classes of a profile in a list. */
export const HEALTH_DOT: Record<HealthState, string> = {
	ok: 'bg-success',
	degraded: 'bg-warning',
	down: 'bg-destructive',
	unknown: 'bg-muted-foreground/40'
};

/** Short "5 min ago" text; empty for null. */
export function agoText(at: number | null | undefined, now: number = Date.now()): string {
	if (!at) return '';
	const s = Math.max(0, Math.round((now - at) / 1000));
	if (s < 60) return 'just now';
	const m = Math.round(s / 60);
	if (m < 60) return `${m} min ago`;
	const h = Math.round(m / 60);
	if (h < 48) return `${h} h ago`;
	return `${Math.round(h / 24)} days ago`;
}

export const isUnhealthy = (h: Pick<ProviderHealth, 'state'> | undefined): boolean => h?.state === 'degraded' || h?.state === 'down';

/** The ids of agents whose model profile is degraded or down, with the profile they run on. */
export function agentsOnUnhealthy(list: readonly ProviderHealth[]): Map<string, ProviderHealth> {
	const out = new Map<string, ProviderHealth>();
	for (const h of list) if (isUnhealthy(h)) for (const id of h.agentIds) out.set(id, h);
	return out;
}

/** One line for a tooltip or a row: "Down: Cannot connect to API (last success 2 h ago)". */
export function healthLine(h: ProviderHealth, now: number = Date.now()): string {
	const state = HEALTH_BADGE[h.state].label;
	const err = h.lastError ? `: ${h.lastError}` : '';
	const ok = h.lastOkAt ? ` (last success ${agoText(h.lastOkAt, now)})` : ' (no success yet)';
	return `${state}${err}${isUnhealthy(h) ? ok : ''}`;
}
