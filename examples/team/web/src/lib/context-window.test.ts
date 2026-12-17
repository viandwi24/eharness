import { describe, expect, test } from 'bun:test';
import { costAtThreshold, effectiveWindow, summarizeAtTokens, windowPresets, windowProblem } from './context-window';

describe('context window setting', () => {
	test('presets are only those below the model window', () => {
		expect(windowPresets(1_000_000)).toEqual([800_000, 500_000, 256_000, 128_000, 64_000]);
		expect(windowPresets(200_000)).toEqual([128_000, 64_000]);
		expect(windowPresets(32_000)).toEqual([]);
	});
	test('effective window is the smaller of custom and model', () => {
		expect(effectiveWindow(1_000_000, null)).toBe(1_000_000);
		expect(effectiveWindow(1_000_000, 256_000)).toBe(256_000);
		expect(effectiveWindow(32_000, 256_000)).toBe(32_000);
		expect(effectiveWindow(undefined, 256_000)).toBe(256_000);
	});
	test('validation', () => {
		expect(windowProblem(500_000, 1_000_000)).toBeUndefined();
		expect(windowProblem(1_000_001, 1_000_000)).toContain('Above');
		expect(windowProblem(10, 1_000_000)).toContain('At least');
	});
	test('cost at the threshold', () => {
		expect(costAtThreshold(1_000_000, 80, 3)).toBeCloseTo(2.4, 6);
		expect(costAtThreshold(1_000_000, 80, undefined)).toBeUndefined();
	});
	test('an agent without its own limit works in the team default, never above the model', () => {
		expect(effectiveWindow(1_000_000, null, 160_000)).toBe(160_000);
		expect(effectiveWindow(32_000, null, 160_000)).toBe(32_000);
		expect(effectiveWindow(undefined, null, 160_000)).toBe(160_000);
		expect(effectiveWindow(1_000_000, 500_000, 160_000)).toBe(500_000);
	});
	test('summarize-at: the team cap applies only to agents on the default window', () => {
		expect(summarizeAtTokens(160_000, 80, false, 104_000)).toBe(104_000);
		expect(summarizeAtTokens(160_000, 50, false, 104_000)).toBe(80_000);
		expect(summarizeAtTokens(500_000, 80, true, 104_000)).toBe(400_000);
		expect(summarizeAtTokens(160_000, 65, false, null)).toBe(104_000);
		expect(summarizeAtTokens(undefined, 65, false, 104_000)).toBeUndefined();
	});
});
