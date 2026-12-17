<script lang="ts">
	import { onMount } from 'svelte';
	import PencilSimpleIcon from 'phosphor-svelte/lib/PencilSimple';
	import PlusIcon from 'phosphor-svelte/lib/Plus';
	import RobotIcon from 'phosphor-svelte/lib/Robot';
	import WarningIcon from 'phosphor-svelte/lib/Warning';
	import { api, fieldErrors } from '#lib/api/index.js';
	import LoginDialog from './LoginDialog.svelte';
	import RuntimeCard from './RuntimeCard.svelte';
	import SchemaForm from '#lib/components/app/SchemaForm.svelte';
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { NativeSelect, NativeSelectOption } from '#lib/components/ui/native-select/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { buildSettings, getPath, initialValues, type FormValues } from '#lib/providers/form.js';
	import {
		authLabel,
		canLogin,
		checkSummary,
		conflictText,
		DRIVER_OFF_TEXT,
		hasInstalling,
		isPersonalProfile,
		permissionHelp,
		permissionLabel,
		PERSONAL_NOTE,
		suggestId,
		testLine,
		validId,
		versionOf,
		type HarnessCheck,
		type HarnessOverview,
		type HarnessProfile,
		type HarnessTest
	} from '#lib/harness/model.js';

	/**
	 * The "Agent runtimes" group of Settings -> Providers: external agent CLIs (Claude Code, Codex,
	 * Antigravity, OpenCode), their installed versions and the profiles that run them. A profile is
	 * picked as the model of an agent, or offered through the Agent runtimes connector.
	 */
	let overview = $state<HarnessOverview | null>(null);
	let loadError = $state('');

	async function load(): Promise<void> {
		try {
			overview = await api.get('/harness');
			loadError = '';
		} catch (e) {
			loadError = e instanceof Error ? e.message : 'Could not load the agent runtimes';
		}
	}
	onMount(() => void load());

	// poll while an install runs
	const installing = $derived(overview !== null && hasInstalling(overview.runtimes));
	$effect(() => {
		if (!installing) return;
		const t = setInterval(() => void load(), 1500);
		return () => clearInterval(t);
	});

	const driverOn = $derived(overview?.driver === 'local');
	const runtimeLabel = (id: string): string => overview?.runtimes.find((r) => r.id === id)?.label ?? id;

	// --- per profile results -------------------------------------------------------------------
	let checks = $state<Record<string, HarnessCheck | { error: string } | 'busy'>>({});
	let tests = $state<Record<string, HarnessTest | { error: string } | 'busy'>>({});

	async function check(id: string): Promise<void> {
		checks[id] = 'busy';
		try {
			checks[id] = await api.post('/harness/profiles/{id}/check', { params: { id } });
		} catch (e) {
			checks[id] = { error: e instanceof Error ? e.message : 'Check failed' };
		}
	}
	async function runTest(id: string): Promise<void> {
		tests[id] = 'busy';
		try {
			tests[id] = await api.post('/harness/profiles/{id}/test', { params: { id } });
		} catch (e) {
			tests[id] = { error: e instanceof Error ? e.message : 'Test failed' };
		}
	}

	async function toggle(p: HarnessProfile, enabled: boolean): Promise<void> {
		try {
			await api.patch('/harness/profiles/{id}', { params: { id: p.id }, body: { enabled } });
			await load();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not change the profile');
			await load();
		}
	}

	// --- login ---------------------------------------------------------------------------------
	let loginFor = $state<HarnessProfile | null>(null);
	let loginOpen = $state(false);
	function startLogin(p: HarnessProfile): void {
		loginFor = p;
		loginOpen = true;
	}
	function loginDone(state: string): void {
		if (state === 'succeeded' && loginFor) void check(loginFor.id);
	}

	// --- dialog: new / edit --------------------------------------------------------------------
	let open = $state(false);
	let mode = $state<'create' | 'edit'>('create');
	let editing = $state<HarnessProfile | undefined>(undefined);
	let runtimeId = $state('');
	let profileId = $state('');
	let idTouched = $state(false);
	let label = $state('');
	let enabled = $state(true);
	let values = $state<FormValues>({});
	let errors = $state<Record<string, string>>({});
	let formError = $state('');
	let saving = $state(false);

	const fields = $derived(overview?.form.fields ?? []);

	/** Open the "new runtime profile" dialog (the Providers page calls it from its "Add" menu). */
	export function startAdd(runtime?: string): void {
		mode = 'create';
		editing = undefined;
		runtimeId = overview?.runtimes.find((r) => r.id === runtime)?.id ?? overview?.runtimes[0]?.id ?? '';
		profileId = '';
		idTouched = false;
		label = '';
		enabled = true;
		values = initialValues(fields);
		errors = {};
		formError = '';
		open = true;
	}
	function startEdit(p: HarnessProfile): void {
		mode = 'edit';
		editing = p;
		runtimeId = p.runtime;
		profileId = p.id;
		label = p.label;
		enabled = p.enabled;
		values = initialValues(fields, p.settings);
		errors = {};
		formError = '';
		open = true;
	}

	$effect(() => {
		if (mode === 'create' && !idTouched) profileId = suggestId(label);
	});

	function serverErrors(e: unknown): Record<string, string> {
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(fieldErrors(e))) out[k.replace(/^settings\./, '')] = v;
		return out;
	}

	const formAuth = $derived(values['authMethod']);
	const formMode = $derived(values['permissionMode']);

	async function onSave(e: SubmitEvent): Promise<void> {
		e.preventDefault();
		formError = '';
		if (mode === 'create' && !validId(profileId)) {
			formError = 'The id uses letters, digits, "_" and "-" (up to 48) and starts with a letter or digit.';
			return;
		}
		const built = buildSettings(fields, values, editing?.settings, mode);
		if (!built.ok) {
			errors = built.errors;
			return;
		}
		// a CLI login, token or system profile is always personal (the server refuses `personal: false`):
		// the switch may still show its blank default, so the method decides
		const method = built.settings['authMethod'];
		if (method === 'cli-login' || method === 'system' || method === 'oauth-token') {
			built.settings = { ...built.settings, personal: true };
		}
		errors = {};
		saving = true;
		try {
			const name = label.trim();
			if (mode === 'create') {
				await api.post('/harness/profiles', { body: { id: profileId, runtime: runtimeId, ...(name ? { label: name } : {}), enabled, settings: built.settings } });
			} else {
				await api.patch('/harness/profiles/{id}', { params: { id: (editing as HarnessProfile).id }, body: { label: name, enabled, settings: built.settings } });
			}
			const savedId = profileId;
			toast.success(mode === 'create' ? 'Profile added' : 'Profile saved');
			open = false;
			await load();
			void check(savedId);
		} catch (err) {
			errors = serverErrors(err);
			formError = err instanceof Error ? err.message : String(err);
		} finally {
			saving = false;
		}
	}

	// --- delete --------------------------------------------------------------------------------
	let confirmDelete = $state<HarnessProfile | null>(null);
	async function remove(): Promise<void> {
		const p = confirmDelete;
		confirmDelete = null;
		if (!p) return;
		try {
			await api.delete('/harness/profiles/{id}', { params: { id: p.id } });
			toast.success('Profile deleted');
			await load();
		} catch (e) {
			toast.error(conflictText(e, 'Could not delete the profile'));
		}
	}
</script>

<div id="runtimes" class="flex scroll-mt-4 flex-col gap-6 border-t border-border pt-6">
	<div class="max-w-xl">
		<h2 class="text-base font-semibold">Agent runtimes</h2>
		<p class="mt-1 text-sm text-muted-foreground">
			External agent CLIs (Claude Code, Codex, Antigravity, OpenCode) run on this server. Add a profile that says how to sign in, what the CLI may do and which version it uses, then either pick it as the model of an agent (Agents, Model), or give an agent the Agent runtimes connector so it can delegate tasks to it.
		</p>
	</div>

	{#if loadError && !overview}
		<p class="text-sm text-destructive-text" role="alert">{loadError}</p>
	{:else if !overview}
		<Skeleton class="h-40 rounded-xl" />
	{:else}
		{#if !driverOn}
			<div class="flex gap-2 rounded-lg border border-border bg-warning-soft px-3 py-2.5 text-sm text-warning-text" role="status" data-testid="harness-driver-off">
				<WarningIcon class="mt-0.5 size-4 shrink-0" />
				<p>{DRIVER_OFF_TEXT}</p>
			</div>
		{/if}

		<section class="flex flex-col gap-3" aria-labelledby="rt-runtimes">
			<h3 id="rt-runtimes" class="text-sm font-medium">Versions</h3>
			{#each overview.runtimes as r (r.id)}
				<RuntimeCard runtime={r} {driverOn} onChange={load} />
			{/each}
		</section>

		<section class="flex flex-col gap-3" aria-labelledby="rt-profiles">
			<div class="flex items-center justify-between gap-3">
				<h3 id="rt-profiles" class="text-sm font-medium">Runtime profiles</h3>
				<Button size="sm" onclick={() => startAdd()} disabled={!driverOn}><PlusIcon class="size-3.5" />New runtime profile</Button>
			</div>
			{#if overview.profiles.length === 0}
				<Empty.Root class="border p-8">
					<Empty.Header>
						<Empty.Media variant="icon"><RobotIcon /></Empty.Media>
						<Empty.Title class="text-sm">No profile yet</Empty.Title>
						<Empty.Description>A profile pins a runtime version, a way to sign in and a permission level.</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{/if}
			{#each overview.profiles as p (p.id)}
				{@const c = checks[p.id]}
				{@const t = tests[p.id]}
				<div class="flex flex-col gap-3 rounded-lg border border-border p-3" data-testid="harness-profile" data-id={p.id}>
					<div class="flex flex-wrap items-center gap-2">
						<span class="text-sm font-medium">{p.label}</span>
						<span class="font-mono text-xs text-muted-foreground">{p.id}</span>
						{#if isPersonalProfile(p)}<Badge variant="warning">Personal</Badge>{/if}
						{#if p.offered}<Badge variant="brand" title="Agents with the Agent runtimes connector can delegate to it">Offered through the connector</Badge>{/if}
						<div class="ml-auto flex items-center gap-2">
							<Switch checked={p.enabled} onCheckedChange={(v: boolean) => void toggle(p, v)} aria-label="Enabled" />
						</div>
					</div>
					<dl class="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
						<dt class="text-muted-foreground">Runtime</dt>
						<dd>{runtimeLabel(p.runtime)} <span class="font-mono text-xs text-muted-foreground">{versionOf(p)}</span></dd>
						<dt class="text-muted-foreground">Sign-in</dt>
						<dd>{authLabel(p.settings.authMethod)}</dd>
						<dt class="text-muted-foreground">Permission</dt>
						<dd>{permissionLabel(p.settings.permissionMode)}</dd>
					</dl>
					<p class="text-xs text-muted-foreground">{permissionHelp(p.runtime, p.settings.permissionMode)}</p>
					{#if isPersonalProfile(p)}
						<p class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="personal-note">{PERSONAL_NOTE}</p>
					{/if}
					<div class="flex flex-wrap items-center gap-1.5">
						<Button size="sm" variant="outline" disabled={c === 'busy'} onclick={() => void check(p.id)}>{#if c === 'busy'}<Spinner class="size-3.5" />{/if}Check</Button>
						<Button size="sm" variant="outline" disabled={t === 'busy' || !driverOn} onclick={() => void runTest(p.id)}>{#if t === 'busy'}<Spinner class="size-3.5" />{/if}Test</Button>
						{#if canLogin(p)}<Button size="sm" variant="outline" disabled={!driverOn} onclick={() => startLogin(p)}>Log in</Button>{/if}
						<Button size="sm" variant="ghost" onclick={() => startEdit(p)}><PencilSimpleIcon class="size-3.5" />Edit</Button>
						<Button size="sm" variant="ghost" class="text-destructive-text" onclick={() => (confirmDelete = p)}>Delete</Button>
					</div>
					{#if c && c !== 'busy'}
						{#if 'error' in c}
							<p class="text-xs text-destructive-text" role="alert">{c.error}</p>
						{:else}
							<p class="text-xs {c.ok ? 'text-success-text' : 'text-destructive-text'}" role="status" data-testid="harness-check">{c.ok ? 'Check passed' : 'Check failed'}: {checkSummary(c)}{#if !c.ok && c.auth}. {c.auth.detail}{/if}</p>
						{/if}
					{/if}
					{#if t && t !== 'busy'}
						{#if 'error' in t}
							<p class="text-xs text-destructive-text" role="alert">{t.error}</p>
						{:else}
							<div class="flex flex-col gap-0.5 text-xs" role="status" data-testid="harness-test">
								<span class={t.ok ? 'text-success-text' : 'text-destructive-text'}>{t.ok ? 'Test passed' : `Test failed (${t.finish})`}{t.message ? `: ${t.message}` : ''}</span>
								{#if t.text}<span class="rounded border border-border bg-muted/40 px-2 py-1 whitespace-pre-wrap">{t.text}</span>{/if}
								<span class="text-muted-foreground">{testLine(t)}</span>
							</div>
						{/if}
					{/if}
				</div>
			{/each}
		</section>
	{/if}
</div>

{#if loginFor}
	<LoginDialog bind:open={loginOpen} profileId={loginFor.id} profileLabel={loginFor.label} onDone={loginDone} />
{/if}

<Dialog.Root bind:open>
	<Dialog.Content elevation="floating" class="flex max-h-[90svh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
		<Dialog.Header class="border-b border-border px-5 py-4 pr-12">
			<Dialog.Title>{mode === 'edit' ? `Edit ${editing?.label ?? 'profile'}` : 'New runtime profile'}</Dialog.Title>
			<Dialog.Description>{mode === 'edit' ? 'Secrets you leave empty keep their saved value.' : 'Choose the runtime, then how it signs in and what it may do.'}</Dialog.Description>
		</Dialog.Header>
		<form id="harness-form" onsubmit={onSave} class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
			<Field.Field>
				<Field.Label for="hf-runtime">Runtime</Field.Label>
				<NativeSelect id="hf-runtime" bind:value={runtimeId} disabled={mode === 'edit' || saving} class="w-full max-w-sm">
					{#each overview?.runtimes ?? [] as r (r.id)}<NativeSelectOption value={r.id}>{r.label}</NativeSelectOption>{/each}
				</NativeSelect>
			</Field.Field>
			<Field.Field>
				<Field.Label for="hf-label">Name</Field.Label>
				<Input id="hf-label" bind:value={label} maxlength={80} placeholder={runtimeLabel(runtimeId)} />
			</Field.Field>
			{#if mode === 'create'}
				<Field.Field>
					<Field.Label for="hf-id">Id</Field.Label>
					<Input id="hf-id" bind:value={profileId} oninput={() => (idTouched = true)} class="font-mono text-xs" maxlength={48} />
					<Field.Description>Letters, digits, "_" and "-". It appears in the tool name and cannot change later.</Field.Description>
				</Field.Field>
			{/if}
			<SchemaForm {fields} bind:values current={editing?.settings} {errors} idPrefix="hf" disabled={saving} />
			{#if typeof formMode === 'string'}<p class="text-xs text-muted-foreground" data-testid="permission-help">{permissionHelp(runtimeId, formMode)}</p>{/if}
			{#if formAuth === 'cli-login' || formAuth === 'system'}
				<p class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="personal-note-form">{PERSONAL_NOTE}</p>
			{/if}
			<Field.Field orientation="horizontal">
				<Field.Content>
					<Field.Label for="hf-enabled">Enabled</Field.Label>
					<Field.Description>A disabled profile cannot be used.</Field.Description>
				</Field.Content>
				<Switch id="hf-enabled" bind:checked={enabled} aria-label="Enabled" />
			</Field.Field>
			{#if formError && !Object.keys(errors).length}<p class="text-sm text-destructive-text" role="alert">{formError}</p>{/if}
		</form>
		<Dialog.Footer class="border-t border-border px-5 py-3">
			<Button type="button" variant="ghost" onclick={() => (open = false)}>Cancel</Button>
			<Button type="submit" form="harness-form" disabled={saving}>{saving ? 'Saving…' : mode === 'edit' ? 'Save changes' : 'Add profile'}</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<AlertDialog.Root open={confirmDelete !== null} onOpenChange={(o) => !o && (confirmDelete = null)}>
	<AlertDialog.Content elevation="floating">
		<AlertDialog.Header>
			<AlertDialog.Title>Delete {confirmDelete?.label}?</AlertDialog.Title>
			<AlertDialog.Description>The saved key or token is removed. A profile an agent still uses cannot be deleted.</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action variant="destructive" onclick={remove}>Delete</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
