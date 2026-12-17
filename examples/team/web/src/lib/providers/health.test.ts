import { expect, test } from 'bun:test';
import { agentsOnUnhealthy, agoText, healthLine, isUnhealthy, type ProviderHealth } from './health';

const h = (over: Partial<ProviderHealth>): ProviderHealth => ({
	profileId: 'p',
	state: 'ok',
	lastOkAt: null,
	lastFailAt: null,
	consecutiveFailures: 0,
	lastError: null,
	lastErrorKind: null,
	failingSince: null,
	lastProbeAt: null,
	nextProbeAt: null,
	agentIds: [],
	...over
});

test('only degraded and down profiles are unhealthy', () => {
	expect(isUnhealthy(h({ state: 'ok' }))).toBe(false);
	expect(isUnhealthy(h({ state: 'unknown' }))).toBe(false);
	expect(isUnhealthy(h({ state: 'degraded' }))).toBe(true);
	expect(isUnhealthy(h({ state: 'down' }))).toBe(true);
});

test('agents of unhealthy profiles are marked', () => {
	const m = agentsOnUnhealthy([h({ profileId: 'a', state: 'down', agentIds: ['x', 'y'] }), h({ profileId: 'b', state: 'ok', agentIds: ['z'] })]);
	expect([...m.keys()]).toEqual(['x', 'y']);
});

test('lines and ages read plainly', () => {
	const now = 10_000_000;
	expect(agoText(now - 5 * 60_000, now)).toBe('5 min ago');
	expect(healthLine(h({ state: 'down', lastError: 'Cannot connect', lastOkAt: now - 3 * 3_600_000 }), now)).toBe('Down: Cannot connect (last success 3 h ago)');
	expect(healthLine(h({ state: 'ok' }), now)).toBe('Healthy');
});
