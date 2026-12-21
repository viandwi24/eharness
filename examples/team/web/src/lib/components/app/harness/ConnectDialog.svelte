<script lang="ts">
	import { untrack } from 'svelte';
	import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
	import CircleIcon from 'phosphor-svelte/lib/Circle';
	import { api } from '#lib/api/index.js';
	import LoginPanel from './LoginPanel.svelte';
	import RuntimeLogo from './RuntimeLogo.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { brandOf, deriveStatus, jobProgress, jobText, testLine, type HarnessInstallJob, type HarnessLogin, type HarnessRuntime, type HarnessTest } from '#lib/harness/model.js';

	/**
	 * Connect a runtime in one dialog, no form: find or install the CLI (progress shown), make the
	 * profile with safe defaults, sign in (or use a key), run a tiny test, done. With `profileId`
	 * the setup step is skipped (sign in again).
	 */
	let {
		open = $bindable(false),
		runtime,
		profileId = undefined,
		newAccount = false,
		signIn = false,
		onChanged
	}: { open: boolean; runtime: HarnessRuntime; profileId?: string | undefined; newAccount?: boolean; /** sign in again even when already signed in (switch accounts) */ signIn?: boolean; onChanged: () => Promise<void> | void } = $props();

	type Phase = 'setup' | 'signin' | 'test' | 'done' | 'error';
	let phase = $state<Phase>('setup');
	let pid = $state<string | undefined>(undefined);
	let job = $state<HarnessInstallJob | undefined>(undefined);
	let setupNote = $state('');
	let errorText = $state('');
	let useKey = $state(false);
	let keyKind = $state<'api-key' | 'oauth-token'>('api-key');
	let secret = $state('');
	let saving = $state(false);
	let keyError = $state('');
	let testing = $state(false);
	let test = $state<HarnessTest | { error: string } | undefined>(undefined);
	let panel = $state<ReturnType<typeof LoginPanel> | undefined>(undefined);
	let runId = 0;
	// the profile this dialog created: a retry continues with it instead of making another account
	let created: string | undefined;

	const brand = $derived(brandOf(runtime.id, runtime.label));
	const isClaude = $derived(runtime.id === 'claude-code');
	const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

	$effect(() => {
		if (open) untrack(() => void begin());
		else {
			runId++;
			created = undefined;
		}
	});

	async function begin(): Promise<void> {
		const mine = ++runId;
		phase = 'setup';
		pid = profileId ?? created;
		job = undefined;
		setupNote = '';
		errorText = '';
		useKey = false;
		secret = '';
		keyError = '';
		test = undefined;
		try {
			if (pid === undefined) {
				let r = await api.post('/harness/runtimes/{runtime}/connect', { params: { runtime: runtime.id }, body: { newAccount } });
				while (r.state === 'installing') {
					job = r.job;
					await sleep(1500);
					if (mine !== runId) return;
					r = await api.post('/harness/runtimes/{runtime}/connect', { params: { runtime: runtime.id }, body: { newAccount } });
				}
				if (mine !== runId) return;
				if (r.state === 'error' || r.profileId === undefined) {
					errorText = r.message ?? 'Could not set it up.';
					phase = 'error';
					return;
				}
				pid = r.profileId;
				created = r.profileId;
				setupNote = r.source === 'installed' ? `Installed ${runtime.label} ${r.version ?? ''}` : r.created === false ? `Using your existing ${runtime.label} connection` : `Found ${runtime.label} on this server`;
				await onChanged();
			} else {
				setupNote = `${runtime.label} is set up`;
			}
			await afterSetup(mine);
		} catch (e) {
			if (mine !== runId) return;
			errorText = e instanceof Error ? e.message : 'Something went wrong.';
			phase = 'error';
		}
	}

	/** Already signed in goes straight to the test, else the sign-in step. */
	async function afterSetup(mine: number): Promise<void> {
		const id = pid as string;
		const [overview, check] = await Promise.all([api.get('/harness'), api.post('/harness/profiles/{id}/check', { params: { id } })]);
		if (mine !== runId) return;
		const profile = overview.profiles.find((p) => p.id === id);
		const st = deriveStatus({ runtime: { id: runtime.id, jobs: [] }, profile, check });
		if (signIn && st.kind !== 'error' && st.kind !== 'needs-signin') phase = 'signin';
		else if (st.kind === 'ready' || st.kind === 'update') await runTest(mine);
		else if (st.kind === 'needs-signin') phase = 'signin';
		else {
			errorText = st.text;
			phase = 'error';
		}
	}

	async function runTest(mine = runId): Promise<void> {
		phase = 'test';
		testing = true;
		test = undefined;
		try {
			const r = await api.post('/harness/profiles/{id}/test', { params: { id: pid as string } });
			if (mine !== runId) return;
			test = r;
			if (r.ok) {
				phase = 'done';
				await onChanged();
			}
		} catch (e) {
			if (mine !== runId) return;
			test = { error: e instanceof Error ? e.message : 'The test failed' };
		} finally {
			if (mine === runId) testing = false;
		}
	}

	async function signedIn(state: HarnessLogin['state']): Promise<void> {
		if (state === 'succeeded') await runTest();
	}

	async function saveKey(e: SubmitEvent): Promise<void> {
		e.preventDefault();
		if (!secret.trim() || !pid) return;
		saving = true;
		keyError = '';
		try {
			await api.patch('/harness/profiles/{id}', {
				params: { id: pid },
				body: { settings: { authMethod: keyKind, personal: null, ...(keyKind === 'api-key' ? { apiKey: secret.trim() } : { oauthToken: secret.trim() }) } }
			});
			secret = '';
			await onChanged();
			await runTest();
		} catch (err) {
			keyError = err instanceof Error ? err.message : 'Could not save the key';
		} finally {
			saving = false;
		}
	}

	async function close(): Promise<void> {
		await panel?.cancel();
		open = false;
		await onChanged();
	}

	const steps = $derived([
		{ id: 'setup', label: 'Set up' },
		{ id: 'signin', label: 'Sign in' },
		{ id: 'test', label: 'Test' }
	]);
	const order: Phase[] = ['setup', 'signin', 'test', 'done'];
	const reached = (id: string): 'done' | 'now' | 'todo' => {
		const cur = order.indexOf(phase === 'error' ? 'setup' : phase);
		const mine = order.indexOf(id as Phase);
		return phase === 'done' || mine < cur ? 'done' : mine === cur ? 'now' : 'todo';
	};
</script>

<Dialog.Root bind:open onOpenChange={(o) => !o && void close()}>
	<Dialog.Content elevation="floating" class="flex max-h-[90svh] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
		<Dialog.Header class="flex-row items-center gap-3 border-b border-border px-5 py-4 pr-12">
			<RuntimeLogo runtime={runtime.id} />
			<div class="min-w-0 text-left">
				<Dialog.Title>Connect {brand.title}</Dialog.Title>
				<Dialog.Description>{brand.vendor}{newAccount ? ' · another account' : ''}</Dialog.Description>
			</div>
		</Dialog.Header>
		<div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4" data-testid="connect-dialog" data-phase={phase}>
			<ol class="flex items-center gap-4 text-sm" aria-label="Steps">
				{#each steps as s (s.id)}
					{@const st = reached(s.id)}
					<li class="flex items-center gap-1.5 {st === 'todo' ? 'text-muted-foreground' : ''}" data-step={s.id} data-state={st}>
						{#if st === 'done'}<CheckCircleIcon class="size-4 text-success-text" weight="fill" />
						{:else if st === 'now' && phase !== 'error'}<Spinner class="size-4" />
						{:else}<CircleIcon class="size-4" />{/if}
						{s.label}
					</li>
				{/each}
			</ol>

			{#if phase === 'setup'}
				{@const pct = job ? jobProgress(job) : null}
				<div class="flex flex-col gap-2" data-testid="connect-setup">
					<p class="text-sm">{job ? `Installing ${runtime.label}…` : `Looking for ${runtime.label} on this server…`}</p>
					{#if job}
						<div class="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Install progress" aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
							<div class="h-full bg-brand transition-[width] {pct === null ? 'w-1/3 animate-pulse' : ''}" style={pct === null ? '' : `width:${pct}%`}></div>
						</div>
						<p class="text-xs text-muted-foreground">{jobText(job)}</p>
					{/if}
				</div>
			{:else if phase === 'error'}
				<div class="flex flex-col gap-3" data-testid="connect-error">
					<p class="text-sm text-destructive-text" role="alert">{errorText}</p>
					<div><Button variant="outline" onclick={() => void begin()}>Retry</Button></div>
				</div>
			{:else if phase === 'signin'}
				<div class="flex flex-col gap-3" data-testid="connect-signin">
					{#if setupNote}<p class="text-sm text-muted-foreground">{setupNote}.</p>{/if}
					{#if !useKey}
						<p class="text-sm">Sign in once so {brand.title} can answer for you.</p>
						{#if pid}<LoginPanel bind:this={panel} profileId={pid} label={brand.signIn} onDone={signedIn} />{/if}
						<button type="button" class="self-start text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onclick={() => { void panel?.cancel(); useKey = true; }} data-testid="use-key">Use an API key instead</button>
					{:else}
						<form onsubmit={saveKey} class="flex flex-col gap-2">
							{#if isClaude}
								<div class="flex gap-3 text-xs">
									<label class="flex items-center gap-1.5"><input type="radio" bind:group={keyKind} value="api-key" />API key</label>
									<label class="flex items-center gap-1.5"><input type="radio" bind:group={keyKind} value="oauth-token" />Token from <span class="font-mono">claude setup-token</span></label>
								</div>
							{/if}
							<label for="connect-key" class="text-sm font-medium">{keyKind === 'oauth-token' ? 'Token' : 'API key'}</label>
							<Input id="connect-key" type="password" bind:value={secret} autocomplete="off" class="font-mono text-xs" />
							<p class="text-xs text-muted-foreground">Stored encrypted and never shown again.</p>
							{#if keyError}<p class="text-sm text-destructive-text" role="alert">{keyError}</p>{/if}
							<div class="flex items-center gap-2">
								<Button type="submit" disabled={saving || !secret.trim()}>{#if saving}<Spinner class="size-4" />{/if}Use this {keyKind === 'oauth-token' ? 'token' : 'key'}</Button>
								<Button type="button" variant="ghost" onclick={() => (useKey = false)}>Back</Button>
							</div>
						</form>
					{/if}
				</div>
			{:else if phase === 'test' || phase === 'done'}
				<div class="flex flex-col gap-2" data-testid="connect-test">
					{#if testing}
						<p class="flex items-center gap-2 text-sm"><Spinner class="size-4" />Running a quick test…</p>
					{:else if test && 'error' in test}
						<p class="text-sm text-destructive-text" role="alert">{test.error}</p>
					{:else if test && !test.ok}
						<p class="text-sm text-destructive-text" role="alert">The test did not pass{test.message ? `: ${test.message}` : ` (${test.finish})`}.</p>
					{:else if test}
						<p class="text-sm font-medium text-success-text" data-testid="connect-ready">Ready. {brand.title} answered: “{test.text}”</p>
						<p class="text-xs text-muted-foreground">{testLine(test)}</p>
					{/if}
					{#if phase === 'done'}
						<p class="text-sm text-muted-foreground">Pick it as the model of an agent (Agents, Model), or let agents delegate to it.</p>
					{/if}
				</div>
			{/if}
		</div>
		<Dialog.Footer class="border-t border-border px-5 py-3">
			{#if phase === 'done'}
				<Button onclick={() => void close()} data-testid="connect-done">Done</Button>
			{:else if phase === 'test' && !testing}
				<Button variant="ghost" onclick={() => void close()}>Finish anyway</Button>
				<Button onclick={() => void runTest()}>Try again</Button>
			{:else}
				<Button variant="ghost" onclick={() => void close()}>Cancel</Button>
			{/if}
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
