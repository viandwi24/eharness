// Pure helpers of Settings -> Providers -> Agent runtimes: states, versions, personal logins, permission help.
// No Svelte, no DOM: tested in model.test.ts.
import type { components } from '../api/schema';

export type HarnessOverview = components['schemas']['HarnessOverview'];
export type HarnessRuntime = components['schemas']['HarnessRuntime'];
export type HarnessProfile = components['schemas']['HarnessProfile'];
export type HarnessInstallJob = components['schemas']['HarnessInstallJob'];
export type HarnessLogin = components['schemas']['HarnessLogin'];
export type HarnessCheck = components['schemas']['HarnessCheck'];
export type HarnessTest = components['schemas']['HarnessTest'];

export type BadgeVariant = 'default' | 'secondary' | 'outline' | 'destructive' | 'success' | 'warning' | 'brand';
export type Badged = { label: string; variant: BadgeVariant };

export const DRIVER_OFF_TEXT =
	'Agent runtimes are disabled on this server. Set TEAM_HARNESS_ROOT to a writable folder and make sure TEAM_HARNESS_DRIVER is not "off", then restart the server.';

export const SYSTEM_ONLY_TEXT = 'Installed by its official installer; the app uses the binary found on this host and cannot pin a version.';

export const PERSONAL_NOTE =
	'Uses your own login. Only you (web, or chats where you are the owner) can use it; vendor terms do not allow serving other people through a personal plan. Use an API key for shared agents.';

/** A profile that runs on a person's own login (CLI login, the host's login or a token of their plan). */
export function isPersonalAuth(authMethod: unknown): boolean {
	return authMethod === 'cli-login' || authMethod === 'system';
}

/** Personal by auth method, or flagged `personal` in its settings. */
export function isPersonalProfile(p: Pick<HarnessProfile, 'settings'>): boolean {
	return isPersonalAuth(p.settings.authMethod) || p.settings.authMethod === 'oauth-token' || p.settings.personal === true;
}

/** Help line of a runtime profile picked as the model of an agent. */
export const RUNTIME_MODEL_HELP = (_runtime: string, label: string): string =>
	`Runs on ${label} with this app's tools.`;

/** Badge of a personal-login runtime profile in the agent's model picker. */
export const PERSONAL_PICK_BADGE = 'Answers only you (personal login)';

/** Profiles that can start a login flow. */
export const canLogin = (p: Pick<HarnessProfile, 'settings'>): boolean => isPersonalAuth(p.settings.authMethod);

export const AUTH_LABEL: Record<string, string> = {
	'api-key': 'API key',
	'oauth-token': 'OAuth token',
	'cli-login': 'CLI login',
	system: 'Host login'
};
export const authLabel = (m: unknown): string => (typeof m === 'string' ? (AUTH_LABEL[m] ?? m) : 'Not set');

export const PERMISSION_LABEL: Record<string, string> = { 'read-only': 'Read-only', edit: 'Edit', full: 'Full access' };
export const permissionLabel = (m: unknown): string => (typeof m === 'string' ? (PERMISSION_LABEL[m] ?? m) : 'Read-only');

/** What a permission mode allows on a runtime. */
export function permissionHelp(runtime: string, mode: unknown): string {
	if (mode === 'edit') return 'May edit files in its working folder; other risky actions are refused.';
	if (mode === 'full') return 'No prompts at all. Only allowed in a sandbox, or when the profile explicitly allows it.';
	if (runtime === 'opencode') return 'Read-only lets OpenCode read files and fetch web pages; it runs no commands and never edits.';
	if (runtime === 'antigravity') return 'Read-only runs Antigravity in plan mode: it produces a plan at most and does not execute commands.';
	return 'May read files and run read-only commands; never edits.';
}

/** Selected version of a profile: a pin, or "system". */
export const versionOf = (p: Pick<HarnessProfile, 'settings'>): string => (typeof p.settings.version === 'string' && p.settings.version !== '' ? p.settings.version : 'system');

const TAG_ORDER = ['stable', 'latest'];

function cmp(a: string, b: string): number {
	const pa = a.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
	const pb = b.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const x = pa[i];
		const y = pb[i];
		if (x === y) continue;
		if (x === undefined) return typeof y === 'string' ? 1 : -1; // 1.0 > 1.0-rc
		if (y === undefined) return typeof x === 'string' ? -1 : 1;
		if (typeof x === 'number' && typeof y === 'number') return x - y;
		if (typeof x === 'number') return 1;
		if (typeof y === 'number') return -1;
		return x < y ? -1 : 1;
	}
	return 0;
}

/** Versions newest first (the server sends oldest first). */
export const sortVersions = (versions: readonly string[]): string[] => [...versions].sort((a, b) => cmp(b, a));

export type VersionOption = { value: string; label: string; tag?: string };

/** Tags first (stable, latest, then the rest by name), then versions newest first; a version a tag points at shows the tag. */
export function versionOptions(versions: readonly string[], tags: Readonly<Record<string, string>>): VersionOption[] {
	const names = Object.keys(tags).sort((a, b) => {
		const ia = TAG_ORDER.indexOf(a);
		const ib = TAG_ORDER.indexOf(b);
		if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
		return a < b ? -1 : 1;
	});
	const out: VersionOption[] = names.map((t) => ({ value: t, label: `${t} (${tags[t]})`, tag: t }));
	for (const v of sortVersions(versions)) {
		const tag = names.find((t) => tags[t] === v);
		out.push({ value: v, label: tag ? `${v} (${tag})` : v });
	}
	return out;
}

export const defaultVersion = (opts: readonly VersionOption[]): string => opts.find((o) => o.tag === 'stable')?.value ?? opts.find((o) => o.tag === 'latest')?.value ?? opts[0]?.value ?? '';

/** Remove is allowed while no profile pins the version. */
export const canRemoveVersion = (v: { pinnedBy: readonly string[] }): boolean => v.pinnedBy.length === 0;

export const PHASE_LABEL: Record<string, string> = { resolve: 'Resolving version', install: 'Installing', verify: 'Verifying', finalize: 'Finishing' };
const PHASE_ORDER = ['resolve', 'install', 'verify', 'finalize'];

/** The CLI does not report bytes: progress is the phase (0..100), null before one is known. */
export function jobProgress(job: Pick<HarnessInstallJob, 'state' | 'phase'>): number | null {
	if (job.state === 'ready') return 100;
	if (job.state === 'error' || job.phase === undefined) return null;
	const i = PHASE_ORDER.indexOf(job.phase);
	return i === -1 ? null : Math.round(((i + 0.5) / PHASE_ORDER.length) * 100);
}

export function jobText(job: HarnessInstallJob): string {
	if (job.state === 'error') return job.error ?? 'Install failed';
	if (job.state === 'ready') return `Installed ${job.installedVersion ?? job.version}`;
	return [job.phase ? (PHASE_LABEL[job.phase] ?? job.phase) : 'Starting', job.message].filter(Boolean).join(': ');
}

/** The job to show for a runtime: one still installing, else the newest. */
export function activeJob(r: Pick<HarnessRuntime, 'jobs'>): HarnessInstallJob | undefined {
	return r.jobs.find((j) => j.state === 'installing') ?? [...r.jobs].sort((a, b) => b.startedAt - a.startedAt)[0];
}

export const hasInstalling = (runtimes: readonly Pick<HarnessRuntime, 'jobs'>[]): boolean => runtimes.some((r) => r.jobs.some((j) => j.state === 'installing'));

export const isSystemOnly = (r: Pick<HarnessRuntime, 'installer'>): boolean => r.installer === 'system-only';

export const LOGIN_STATE: Record<HarnessLogin['state'], Badged> = {
	starting: { label: 'Starting', variant: 'secondary' },
	waiting: { label: 'Waiting for you', variant: 'warning' },
	succeeded: { label: 'Signed in', variant: 'success' },
	failed: { label: 'Failed', variant: 'destructive' },
	cancelled: { label: 'Cancelled', variant: 'outline' }
};
export const loginBadge = (s: HarnessLogin['state']): Badged => LOGIN_STATE[s];
export const isLoginDone = (s: HarnessLogin['state']): boolean => s === 'succeeded' || s === 'failed' || s === 'cancelled';

/** Badge of an install job state. */
export function jobBadge(job: Pick<HarnessInstallJob, 'state'>): Badged {
	return job.state === 'ready' ? { label: 'Ready', variant: 'success' } : job.state === 'error' ? { label: 'Failed', variant: 'destructive' } : { label: 'Installing', variant: 'warning' };
}

/** One line for the result of a Check. */
export function checkSummary(c: HarnessCheck): string {
	if (c.ok) return `Ready${c.version ? ` (version ${c.version})` : ''}${c.auth?.detail ? `. ${c.auth.detail}` : ''}`;
	return c.problems.length > 0 ? c.problems.join(' ') : 'Not ready';
}

/** One line for the result of a Test. */
export function testLine(t: HarnessTest): string {
	const bits = [`${(t.durationMs / 1000).toFixed(1)} s`];
	if (t.costUsd !== undefined) bits.push(`$${t.costUsd.toFixed(4)}`);
	if (t.inputTokens !== undefined || t.outputTokens !== undefined) bits.push(`${t.inputTokens ?? 0} in / ${t.outputTokens ?? 0} out tokens`);
	return bits.join(' · ');
}

/** The last lines of a CLI output, for the login dialog. */
export function outputTail(output: string, lines = 12): string {
	const all = output.replace(/\r/g, '').trimEnd().split('\n');
	return all.slice(-lines).join('\n');
}

/** Message for a 409 on delete (`PROFILE_IN_USE`, `RUNTIME_IN_USE`), else the error text. */
export function conflictText(e: unknown, fallback: string): string {
	const err = e as { status?: number; code?: string; message?: string } | null;
	if (err?.code === 'PROFILE_IN_USE') return `${err.message || 'An agent still uses this profile.'} Remove it from the agents first.`;
	if (err?.code === 'RUNTIME_IN_USE') return `${err.message || 'A profile pins this version.'} Change or delete those profiles first.`;
	return err?.message || fallback;
}

/** Profile id from a label: letters, digits, `-` and `_`, up to 48, starting with a letter or digit. */
export function suggestId(label: string): string {
	return label
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
}
export const validId = (id: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(id);

// --- Connect flow: one card per runtime ------------------------------------------------------------

export type RuntimeBrand = { title: string; vendor: string; description: string; signIn: string; accent: string };

/** What a person sees for a runtime: the account it signs in with, not the CLI's jargon. */
export const RUNTIME_BRANDS: Record<string, RuntimeBrand> = {
	'claude-code': { title: 'Claude', vendor: 'Claude Code', description: 'Anthropic’s coding agent. Uses your Claude plan.', signIn: 'Sign in with Claude', accent: '#d97757' },
	codex: { title: 'ChatGPT', vendor: 'Codex', description: 'OpenAI’s coding agent. Uses your ChatGPT plan.', signIn: 'Sign in with ChatGPT', accent: '#10a37f' },
	antigravity: { title: 'Gemini', vendor: 'Antigravity', description: 'Google’s coding agent. Uses your Google account.', signIn: 'Sign in with Google', accent: '#4285f4' },
	opencode: { title: 'OpenCode', vendor: 'OpenCode', description: 'Open-source agent. Works with many model providers.', signIn: 'Sign in', accent: '#6b7280' }
};
export const brandOf = (runtime: string, label = runtime): RuntimeBrand => RUNTIME_BRANDS[runtime] ?? { title: label, vendor: label, description: 'An agent that runs on this server.', signIn: 'Sign in', accent: '#6b7280' };

/** Profile id the server gives a new account: the runtime's short name, then `-2`, `-3`... */
export function suggestProfileId(runtime: string, existing: readonly string[]): string {
	const base = runtime === 'claude-code' ? 'claude' : runtime;
	const taken = new Set(existing);
	for (let n = 1; ; n++) {
		const id = n === 1 ? base : `${base}-${n}`;
		if (!taken.has(id)) return id;
	}
}

/** Newer than: compares dotted versions numerically (a pre-release is older than its release). */
export const isNewerVersion = (a: string, b: string): boolean => cmp(a, b) > 0;

export type RuntimeStatusKind = 'not-connected' | 'installing' | 'checking' | 'needs-signin' | 'ready' | 'update' | 'error';
export type RuntimeStatus = { kind: RuntimeStatusKind; text: string; progress?: number | null; tone: 'muted' | 'warning' | 'success' | 'destructive' };
export type CheckState = HarnessCheck | { error: string } | 'busy' | undefined;

/** Short readable part of the CLI's own status line ("Logged in using claude.ai"), or undefined. */
export function accountNote(c: HarnessCheck | undefined): string | undefined {
	const d = c?.auth?.detail?.replace(/\s+/g, ' ').trim();
	if (!d || d.length > 60) return undefined;
	// "Signed in (claude.ai, team)." reads better as "signed in with claude.ai, team"
	const m = /^signed in \((.+)\)\.?$/i.exec(d);
	return m ? `signed in with ${m[1]}` : d;
}

/**
 * The one status line of a card or an account: Not connected, Installing 42%, Needs sign-in,
 * Ready, Update available, or an error in plain words.
 */
export function deriveStatus(input: {
	runtime: Pick<HarnessRuntime, 'id' | 'jobs'>;
	profile?: Pick<HarnessProfile, 'id' | 'settings'> | undefined;
	check?: CheckState;
	/** Newest version the registry offers (the `latest` tag), when known. */
	latest?: string | undefined;
}): RuntimeStatus {
	const { runtime, profile, check, latest } = input;
	const job = activeJob(runtime);
	if (profile === undefined) {
		if (job?.state === 'installing') {
			const pct = jobProgress(job);
			return { kind: 'installing', text: pct === null ? 'Installing…' : `Installing ${pct}%`, progress: pct, tone: 'warning' };
		}
		if (job?.state === 'error') return { kind: 'error', text: job.error ?? 'The install failed', tone: 'destructive' };
		return { kind: 'not-connected', text: 'Not connected', tone: 'muted' };
	}
	if (check === undefined || check === 'busy') return { kind: 'checking', text: 'Checking…', tone: 'muted' };
	if ('error' in check) return { kind: 'error', text: check.error, tone: 'destructive' };
	if (!check.installed) return { kind: 'error', text: 'The CLI is not installed on this host any more', tone: 'destructive' };
	const method = profile.settings.authMethod;
	if (isPersonalAuth(method) && check.auth && !check.auth.loggedIn) {
		// OpenCode's free `opencode/` models need no sign-in
		const model = profile.settings.model;
		if (runtime.id === 'opencode' && typeof model === 'string' && model.startsWith('opencode/')) return { kind: 'ready', text: 'Ready (the free model needs no sign-in)', tone: 'success' };
		return { kind: 'needs-signin', text: 'Needs sign-in', tone: 'warning' };
	}
	if (!check.ok) return { kind: 'error', text: check.problems.length > 0 ? check.problems.join(' ') : 'Not ready', tone: 'destructive' };
	const pinned = versionOf(profile);
	if (pinned !== 'system' && latest !== undefined && isNewerVersion(latest, pinned)) return { kind: 'update', text: `Update available (${latest})`, tone: 'warning' };
	const note = accountNote(check);
	return { kind: 'ready', text: note ? `Ready · ${note}` : 'Ready', tone: 'success' };
}

/** The label of the primary button for a status. */
export function primaryAction(kind: RuntimeStatusKind): 'connect' | 'sign-in' | 'update' | 'retry' | 'test' | 'none' {
	switch (kind) {
		case 'not-connected':
			return 'connect';
		case 'needs-signin':
			return 'sign-in';
		case 'update':
			return 'update';
		case 'error':
			return 'retry';
		case 'ready':
			return 'test';
		default:
			return 'none';
	}
}

/** The documented models of a runtime plus a custom one (`Other…`) the picker offers. */
export const CUSTOM_MODEL = '__custom__';
export const DEFAULT_MODEL_LABEL = 'Default (the CLI decides)';
export function modelChoice(models: readonly { id: string; label: string }[], value: string | null | undefined): { select: string; custom: string } {
	if (!value) return { select: '', custom: '' };
	return models.some((m) => m.id === value) ? { select: value, custom: '' } : { select: CUSTOM_MODEL, custom: value };
}

/** Text of the sandbox row in Advanced: why it is off, or what it does. */
export const sandboxHelp = (s: { ok: boolean; reason?: string | undefined }): string =>
	s.ok ? 'Runs the CLI inside the OS sandbox: it can only write to its working folder.' : `Not available on this host${s.reason ? ` (${s.reason})` : ''}. The CLI runs without a sandbox.`;
