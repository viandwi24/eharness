import { describe, expect, test } from 'bun:test';
import { buildSettings, initialValues } from '../providers/form';
import { activeJob, canLogin, canRemoveVersion, checkSummary, conflictText, defaultVersion, hasInstalling, isLoginDone, isSystemOnly, isPersonalProfile, jobProgress, jobText, loginBadge, outputTail, permissionHelp, sortVersions, suggestId, testLine, validId, versionOf, versionOptions } from './model';

const job = (o: object) => ({ runtime: 'codex', version: 'latest', state: 'installing' as const, startedAt: 1, ...o });

describe('versions', () => {
	test('sorts newest first, numerically', () => {
		expect(sortVersions(['1.9.0', '1.10.0', '1.2.0', '2.0.0-rc.1', '2.0.0'])).toEqual(['2.0.0', '2.0.0-rc.1', '1.10.0', '1.9.0', '1.2.0']);
	});
	test('tags first, then versions with their tag', () => {
		const o = versionOptions(['1.0.0', '1.1.0'], { latest: '1.1.0', stable: '1.0.0', next: '1.2.0-beta' });
		expect(o.map((x) => x.value)).toEqual(['stable', 'latest', 'next', '1.1.0', '1.0.0']);
		expect(o[3]?.label).toBe('1.1.0 (latest)');
		expect(defaultVersion(o)).toBe('stable');
		expect(defaultVersion(versionOptions(['1.0.0'], { latest: '1.0.0' }))).toBe('latest');
		expect(defaultVersion([])).toBe('');
	});
	test('remove only when nothing pins it', () => {
		expect(canRemoveVersion({ pinnedBy: [] })).toBe(true);
		expect(canRemoveVersion({ pinnedBy: ['a'] })).toBe(false);
	});
});

describe('install jobs', () => {
	test('progress follows the phase', () => {
		expect(jobProgress(job({}))).toBeNull();
		expect(jobProgress(job({ phase: 'resolve' }))).toBe(13);
		expect(jobProgress(job({ phase: 'verify' }))).toBe(63);
		expect(jobProgress(job({ state: 'ready' }))).toBe(100);
		expect(jobProgress(job({ state: 'error', phase: 'install' }))).toBeNull();
	});
	test('text and active job', () => {
		expect(jobText(job({ phase: 'install', message: 'npm i' }))).toBe('Installing: npm i');
		expect(jobText(job({ state: 'error', error: 'boom' }))).toBe('boom');
		const old = job({ state: 'error', startedAt: 1 });
		const run = job({ startedAt: 5 });
		expect(activeJob({ jobs: [old, run] })).toBe(run);
		expect(activeJob({ jobs: [old, job({ state: 'ready', startedAt: 9 })] })?.startedAt).toBe(9);
		expect(hasInstalling([{ jobs: [old] }, { jobs: [run] }])).toBe(true);
		expect(hasInstalling([{ jobs: [old] }])).toBe(false);
	});
});

describe('login', () => {
	test('badges and terminal states', () => {
		expect(loginBadge('waiting').variant).toBe('warning');
		expect(loginBadge('succeeded').label).toBe('Signed in');
		expect(isLoginDone('waiting')).toBe(false);
		expect(isLoginDone('cancelled')).toBe(true);
	});
	test('output tail', () => {
		expect(outputTail('a\nb\nc\n', 2)).toBe('b\nc');
	});
});

describe('personal profiles', () => {
	test('cli-login and system are personal and can log in', () => {
		expect(isPersonalProfile({ settings: { authMethod: 'cli-login' } })).toBe(true);
		expect(isPersonalProfile({ settings: { authMethod: 'system' } })).toBe(true);
		expect(isPersonalProfile({ settings: { authMethod: 'api-key', personal: true } })).toBe(true);
		expect(isPersonalProfile({ settings: { authMethod: 'api-key' } })).toBe(false);
		expect(canLogin({ settings: { authMethod: 'api-key' } })).toBe(false);
		expect(canLogin({ settings: { authMethod: 'system' } })).toBe(true);
	});
	test('version and permission help', () => {
		expect(versionOf({ settings: { version: '2.1.0' } })).toBe('2.1.0');
		expect(versionOf({ settings: {} })).toBe('system');
		expect(permissionHelp('antigravity', 'read-only')).toContain('plan mode');
		expect(permissionHelp('opencode', 'read-only')).toContain('no commands');
		expect(permissionHelp('codex', 'read-only')).toContain('never edits');
		expect(permissionHelp('codex', 'edit')).toContain('edit files');
	});
});

describe('results', () => {
	test('check and test lines', () => {
		expect(checkSummary({ ok: true, enabled: true, installed: true, authReady: true, version: '1.2', auth: { loggedIn: true, detail: 'Logged in' }, problems: [] })).toBe('Ready (version 1.2). Logged in');
		expect(checkSummary({ ok: false, enabled: true, installed: false, authReady: false, problems: ['Not installed'] })).toBe('Not installed');
		expect(testLine({ ok: true, finish: 'stop', text: 'hi', durationMs: 2500, costUsd: 0.0123, inputTokens: 10, outputTokens: 3 })).toBe('2.5 s · $0.0123 · 10 in / 3 out tokens');
		expect(testLine({ ok: true, finish: 'stop', text: 'hi', durationMs: 400 })).toBe('0.4 s');
	});
	test('conflict messages', () => {
		expect(conflictText({ code: 'PROFILE_IN_USE', message: 'Used by 2 agents.' }, 'x')).toContain('Used by 2 agents.');
		expect(conflictText(new Error('nope'), 'x')).toBe('nope');
		expect(conflictText(null, 'fallback')).toBe('fallback');
	});
});

describe('ids and form values', () => {
	test('suggest and validate ids', () => {
		expect(suggestId('My Claude Code!')).toBe('my-claude-code');
		expect(validId('my-claude')).toBe(true);
		expect(validId('-bad')).toBe(false);
		expect(validId('')).toBe(false);
	});
	test('form values build the settings with the providers helpers', () => {
		const fields = [
			{ path: 'authMethod', label: 'Auth', kind: 'enum', required: true, group: 'auth', options: [{ value: 'api-key', label: 'API key' }], default: 'api-key' },
			{ path: 'apiKey', label: 'API key', kind: 'string', secret: true, required: true, group: 'auth' }
		] as never;
		const values = initialValues(fields);
		expect(values.authMethod).toBe('api-key');
		expect(buildSettings(fields, values, undefined, 'create').ok).toBe(false);
		values.apiKey = 'sk-1';
		expect(buildSettings(fields, values, undefined, 'create')).toEqual({ ok: true, settings: { authMethod: 'api-key', apiKey: 'sk-1' } });
		const stored = { authMethod: 'api-key', apiKey: { set: true } };
		expect(buildSettings(fields, initialValues(fields, stored), stored, 'edit')).toEqual({ ok: true, settings: { authMethod: 'api-key' } });
	});
});

describe('installer kinds', () => {
	test('only system-only runtimes lack an install picker; npm and github runtimes can pin', () => {
		expect(isSystemOnly({ installer: 'system-only' })).toBe(true);
		expect(isSystemOnly({ installer: 'npm' })).toBe(false);
		expect(isSystemOnly({ installer: 'github' })).toBe(false);
	});
});
