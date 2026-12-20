<script lang="ts">
	import { onMount } from 'svelte';
	import WarningIcon from 'phosphor-svelte/lib/Warning';
	import { api } from '#lib/api/index.js';
	import RuntimeConnectCard from './RuntimeConnectCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { DRIVER_OFF_TEXT, hasInstalling, type HarnessOverview } from '#lib/harness/model.js';

	/**
	 * The "Agent runtimes" group of Settings -> Providers: one card per external agent (Claude,
	 * ChatGPT, Gemini, OpenCode). Connect an account, then pick it as the model of an agent or let
	 * agents delegate to it.
	 */
	let overview = $state<HarnessOverview | null>(null);
	let loadError = $state('');
	let cards = $state<Record<string, ReturnType<typeof RuntimeConnectCard> | undefined>>({});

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

	/** Open Connect for a runtime (the Providers page "New" menu calls it): a second one is another account. */
	export function startAdd(runtime?: string): void {
		const r = overview?.runtimes.find((x) => x.id === runtime) ?? overview?.runtimes[0];
		if (!r) return;
		const has = overview?.profiles.some((p) => p.runtime === r.id) ?? false;
		cards[r.id]?.connect({ newAccount: has });
	}
</script>

<div id="runtimes" class="flex scroll-mt-4 flex-col gap-4 border-t border-border pt-6">
	<div class="max-w-xl">
		<h2 class="text-base font-semibold">Agent runtimes</h2>
		<p class="mt-1 text-sm text-muted-foreground">Connect an account, then pick it as the model of an agent. They run on this server and use your own plan.</p>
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
		<div class="grid gap-3 md:grid-cols-2" data-testid="runtime-grid">
			{#each overview.runtimes as r (r.id)}
				<RuntimeConnectCard bind:this={cards[r.id]} runtime={r} profiles={overview.profiles.filter((p) => p.runtime === r.id)} sandbox={overview.sandbox} {driverOn} onChanged={load} />
			{/each}
		</div>
	{/if}
</div>
