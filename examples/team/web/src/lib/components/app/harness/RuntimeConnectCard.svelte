<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import DotsThreeIcon from 'phosphor-svelte/lib/DotsThree';
	import { api } from '#lib/api/index.js';
	import ConnectDialog from './ConnectDialog.svelte';
	import RuntimeLogo from './RuntimeLogo.svelte';
	import RuntimeSettingsDialog from './RuntimeSettingsDialog.svelte';
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';
	import { brandOf, canLogin, conflictText, deriveStatus, isPersonalProfile, jobProgress, primaryAction, testLine, type CheckState, type HarnessOverview, type HarnessProfile, type HarnessRuntime, type HarnessTest } from '#lib/harness/model.js';

	/**
	 * One runtime as a card: what it is, one status line per account and one primary button.
	 * Connect, sign in, update, retry and test all go through the same few dialogs.
	 */
	let {
		runtime,
		profiles,
		sandbox,
		driverOn,
		onChanged
	}: { runtime: HarnessRuntime; profiles: HarnessProfile[]; sandbox: HarnessOverview['sandbox']; driverOn: boolean; onChanged: () => Promise<void> | void } = $props();

	const brand = $derived(brandOf(runtime.id, runtime.label));
	let checks = $state<Record<string, CheckState>>({});
	let tests = $state<Record<string, HarnessTest | { error: string } | 'busy'>>({});
	let latest = $state<string | undefined>(undefined);
	let updating = $state<Record<string, boolean>>({});

	async function check(id: string): Promise<void> {
		checks[id] = 'busy';
		try {
			checks[id] = await api.post('/harness/profiles/{id}/check', { params: { id } });
		} catch (e) {
			checks[id] = { error: e instanceof Error ? e.message : 'Could not check' };
		}
	}
	// check each account once it shows up (a new one, or after a change)
	$effect(() => {
		for (const p of profiles) if (checks[p.id] === undefined) void check(p.id);
	});

	onMount(() => {
		if (runtime.installer === 'system-only') return;
		void api.get('/harness/runtimes/{runtime}/versions', { params: { runtime: runtime.id } }).then(
			(v) => (latest = v.tags['latest']),
			() => {}
		);
	});

	async function changed(): Promise<void> {
		await onChanged();
		for (const p of profiles) void check(p.id);
	}

	// --- dialogs ----------------------------------------------------------------------------
	let connectOpen = $state(false);
	let connectFor = $state<string | undefined>(undefined);
	let connectNew = $state(false);
	let connectSignIn = $state(false);
	let settingsKey = $state(0);
	let alive = true;
	onDestroy(() => (alive = false));
	let settingsFor = $state<HarnessProfile | undefined>(undefined);
	let settingsOpen = $state(false);
	let confirmRemove = $state<HarnessProfile | undefined>(undefined);

	export function connect(opts: { profileId?: string; newAccount?: boolean; signIn?: boolean } = {}): void {
		connectFor = opts.profileId;
		connectNew = opts.newAccount ?? false;
		connectSignIn = opts.signIn ?? false;
		connectOpen = true;
	}
	function openSettings(p: HarnessProfile): void {
		settingsFor = p;
		settingsKey++; // a fresh dialog each time: Cancel drops unsaved edits
		settingsOpen = true;
	}

	async function runTest(id: string): Promise<void> {
		tests[id] = 'busy';
		try {
			tests[id] = await api.post('/harness/profiles/{id}/test', { params: { id } });
		} catch (e) {
			tests[id] = { error: e instanceof Error ? e.message : 'Test failed' };
		}
	}

	async function update(p: HarnessProfile): Promise<void> {
		if (!latest || updating[p.id]) return;
		updating[p.id] = true;
		try {
			await api.post('/harness/runtimes/{runtime}/install', { params: { runtime: runtime.id }, body: { version: latest } });
			// poll the overview until that install ends (bounded; stops when the card goes away)
			for (let i = 0; ; i++) {
				if (i >= 400) throw new Error('The update is taking too long. Check the version list later.');
				await new Promise((r) => setTimeout(r, 1500));
				if (!alive) return;
				const o = await api.get('/harness');
				const job = o.runtimes.find((r) => r.id === runtime.id)?.jobs.find((j) => j.version === latest);
				if (job?.state === 'error') throw new Error(job.error ?? 'The install failed');
				if (job?.state === 'ready') break;
				if (job === undefined) {
					const done = o.runtimes.find((r) => r.id === runtime.id)?.installed.some((i) => i.version === latest);
					if (done) break;
				}
			}
			await api.patch('/harness/profiles/{id}', { params: { id: p.id }, body: { settings: { version: latest } } });
			toast.success(`Updated to ${latest}`);
			await changed();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not update');
		} finally {
			updating[p.id] = false;
		}
	}

	async function remove(): Promise<void> {
		const p = confirmRemove;
		confirmRemove = undefined;
		if (!p) return;
		try {
			await api.delete('/harness/profiles/{id}', { params: { id: p.id } });
			delete checks[p.id];
			delete tests[p.id];
			toast.success(`Removed ${p.label}`);
			await onChanged();
		} catch (e) {
			toast.error(conflictText(e, 'Could not remove it'));
		}
	}

	function primary(p: HarnessProfile | undefined, kind: ReturnType<typeof primaryAction>): void {
		if (kind === 'connect') connect();
		else if (kind === 'sign-in' && p) connect({ profileId: p.id });
		else if (kind === 'update' && p) void update(p);
		else if (kind === 'retry') {
			if (p) {
				void check(p.id).then(() => {
					const st = deriveStatus({ runtime, profile: p, check: checks[p.id] });
					if (st.kind === 'error') connect({ profileId: p.id });
				});
			} else connect();
		} else if (kind === 'test' && p) void runTest(p.id);
	}
	const BUTTON: Record<string, string> = { connect: 'Connect', 'sign-in': 'Sign in', update: 'Update', retry: 'Retry', test: 'Test' };
</script>

{#snippet account(p: HarnessProfile | undefined)}
	{@const status = deriveStatus({ runtime, profile: p, check: p ? checks[p.id] : undefined, latest })}
	{@const action = p && updating[p.id] ? 'none' : primaryAction(status.kind)}
	{@const t = p ? tests[p.id] : undefined}
	<div class="flex flex-col gap-1.5" data-testid="runtime-account" data-id={p?.id} data-status={status.kind}>
		<div class="flex flex-wrap items-center gap-2">
			<div class="min-w-0 flex-1">
				{#if p && profiles.length > 1}<div class="truncate text-sm font-medium">{p.label}</div>{/if}
				<div class="flex items-center gap-1.5 text-sm {status.tone === 'success' ? 'text-success-text' : status.tone === 'destructive' ? 'text-destructive-text' : status.tone === 'warning' ? 'text-warning-text' : 'text-muted-foreground'}" data-testid="runtime-status">
					{#if status.kind === 'installing' || status.kind === 'checking' || (p && updating[p.id])}<Spinner class="size-3.5" />{/if}
					<span class="min-w-0 break-words" title={status.text}>{p && updating[p.id] ? 'Updating…' : status.text}</span>
				</div>
			</div>
			{#if action !== 'none'}
				<Button size="sm" variant={action === 'test' ? 'outline' : 'default'} disabled={!driverOn || t === 'busy'} onclick={() => primary(p, action)} data-testid="runtime-primary">
					{#if t === 'busy'}<Spinner class="size-3.5" />{/if}{BUTTON[action]}
				</Button>
			{/if}
			{#if p}
				<DropdownMenu.Root>
					<DropdownMenu.Trigger>
						{#snippet child({ props })}
							<Button {...props} size="icon-sm" variant="ghost" aria-label="More for {p.label}" data-testid="runtime-menu"><DotsThreeIcon class="size-5" weight="bold" /></Button>
						{/snippet}
					</DropdownMenu.Trigger>
					<DropdownMenu.Content align="end">
						<DropdownMenu.Item disabled={!driverOn} onSelect={() => void runTest(p.id)}>Test</DropdownMenu.Item>
						{#if canLogin(p)}<DropdownMenu.Item disabled={!driverOn} onSelect={() => connect({ profileId: p.id, signIn: true })}>Sign in again</DropdownMenu.Item>{/if}
						{#if p.settings.version !== 'system' && latest}<DropdownMenu.Item disabled={!driverOn || updating[p.id]} onSelect={() => void update(p)}>Update to latest</DropdownMenu.Item>{/if}
						<DropdownMenu.Item onSelect={() => openSettings(p)}>Advanced settings…</DropdownMenu.Item>
						<DropdownMenu.Separator />
						<DropdownMenu.Item disabled={!driverOn} onSelect={() => connect({ newAccount: true })}>Add another account</DropdownMenu.Item>
						<DropdownMenu.Item class="text-destructive-text" onSelect={() => (confirmRemove = p)}>Remove</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Root>
			{/if}
		</div>
		{#if status.kind === 'installing' && status.progress != null}
			<div class="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Install progress" aria-valuenow={status.progress} aria-valuemin={0} aria-valuemax={100}>
				<div class="h-full bg-brand transition-[width]" style="width:{status.progress}%"></div>
			</div>
		{/if}
		{#if p && isPersonalProfile(p)}<p class="text-xs text-muted-foreground" data-testid="personal-note">Answers only you (personal login)</p>{/if}
		{#if p && !p.enabled}<Badge variant="outline" class="self-start">Disabled</Badge>{/if}
		{#if t && t !== 'busy'}
			{#if 'error' in t}
				<p class="text-xs text-destructive-text" role="alert">{t.error}</p>
			{:else}
				<p class="text-xs {t.ok ? 'text-success-text' : 'text-destructive-text'}" role="status" data-testid="harness-test">{t.ok ? `It works: “${t.text}”` : `The test did not pass${t.message ? `: ${t.message}` : ` (${t.finish})`}`} · {testLine(t)}</p>
			{/if}
		{/if}
	</div>
{/snippet}

<div class="flex flex-col gap-3 rounded-xl border border-border p-4" data-testid="runtime-card" data-runtime={runtime.id}>
	<div class="flex items-start gap-3">
		<RuntimeLogo runtime={runtime.id} />
		<div class="min-w-0">
			<h3 class="text-sm font-semibold">{brand.title}{#if brand.vendor !== brand.title} <span class="font-normal text-muted-foreground">· {brand.vendor}</span>{/if}</h3>
			<p class="text-xs text-muted-foreground">{brand.description}</p>
		</div>
	</div>
	{#if profiles.length === 0}
		{@render account(undefined)}
	{:else}
		<div class="flex flex-col gap-3 divide-y divide-border [&>*:not(:first-child)]:pt-3">
			{#each profiles as p (p.id)}{@render account(p)}{/each}
		</div>
	{/if}
</div>

<ConnectDialog bind:open={connectOpen} {runtime} profileId={connectFor} newAccount={connectNew} signIn={connectSignIn} onChanged={changed} />
{#if settingsFor}
	{#key `${settingsFor.id}:${settingsFor.updatedAt}:${settingsKey}`}
		<RuntimeSettingsDialog bind:open={settingsOpen} {runtime} profile={settingsFor} {sandbox} onChanged={changed} />
	{/key}
{/if}

<AlertDialog.Root open={confirmRemove !== undefined} onOpenChange={(o) => !o && (confirmRemove = undefined)}>
	<AlertDialog.Content elevation="floating">
		<AlertDialog.Header>
			<AlertDialog.Title>Remove {confirmRemove?.label}?</AlertDialog.Title>
			<AlertDialog.Description>The sign-in this app keeps for it is removed. An agent that still uses it must be changed first.</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action variant="destructive" onclick={remove}>Remove</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
