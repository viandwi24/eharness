<script lang="ts">
	import DownloadSimpleIcon from 'phosphor-svelte/lib/DownloadSimple';
	import { api } from '#lib/api/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { NativeSelect, NativeSelectOption } from '#lib/components/ui/native-select/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';
	import { formatBytes } from '#lib/browser/model.js';
	import { activeJob, canRemoveVersion, conflictText, defaultVersion, isSystemOnly, jobBadge, jobProgress, jobText, SYSTEM_ONLY_TEXT, versionOptions, type HarnessRuntime, type VersionOption } from '#lib/harness/model.js';
	import { formatDateTime } from '#lib/time.js';

	/** One runtime: the host binary, the installed versions, and the install picker (versions load on demand). */
	let { runtime, driverOn, onChange }: { runtime: HarnessRuntime; driverOn: boolean; onChange: () => Promise<void> | void } = $props();

	let options = $state<VersionOption[] | null>(null);
	let loading = $state(false);
	let picked = $state('');
	let busy = $state(false);
	let removing = $state<string | null>(null);
	let versionsError = $state('');

	const job = $derived(activeJob(runtime));
	const installing = $derived(runtime.jobs.some((j) => j.state === 'installing'));
	const systemOnly = $derived(isSystemOnly(runtime));

	async function loadVersions(): Promise<void> {
		if (options !== null || loading) return;
		loading = true;
		versionsError = '';
		try {
			const r = await api.get('/harness/runtimes/{runtime}/versions', { params: { runtime: runtime.id } });
			options = versionOptions(r.versions, r.tags);
			picked = defaultVersion(options);
		} catch (e) {
			versionsError = e instanceof Error ? e.message : 'Could not load the versions';
		} finally {
			loading = false;
		}
	}

	async function install(): Promise<void> {
		if (!picked) return;
		busy = true;
		try {
			await api.post('/harness/runtimes/{runtime}/install', { params: { runtime: runtime.id }, body: { version: picked } });
			await onChange();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not start the install');
		} finally {
			busy = false;
		}
	}

	async function remove(version: string): Promise<void> {
		removing = version;
		try {
			await api.delete('/harness/runtimes/{runtime}/versions/{version}', { params: { runtime: runtime.id, version } });
			toast.success(`Removed ${runtime.label} ${version}`);
			await onChange();
		} catch (e) {
			toast.error(conflictText(e, 'Could not remove the version'));
		} finally {
			removing = null;
		}
	}
</script>

<div class="flex flex-col gap-3 rounded-lg border border-border p-3" data-testid="harness-runtime" data-runtime={runtime.id}>
	<div class="flex flex-wrap items-center gap-2">
		<span class="text-sm font-medium">{runtime.label}</span>
		<span class="font-mono text-xs text-muted-foreground">{runtime.binary}</span>
		{#if runtime.system}
			<Badge variant="success">Found on host</Badge>
		{:else}
			<Badge variant="outline">Host binary not found</Badge>
		{/if}
	</div>
	<p class="text-xs text-muted-foreground">
		{#if runtime.system}Host binary: <span class="font-mono">{runtime.system.path}</span> (version {runtime.system.version}){:else}No <span class="font-mono">{runtime.binary}</span> binary was found on this host.{/if}
	</p>

	{#if runtime.installed.length > 0}
		<ul class="flex flex-col divide-y divide-border rounded-md border border-border text-sm" aria-label="Installed versions">
			{#each runtime.installed as v (v.version)}
				<li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
					<span class="font-mono">{v.version}</span>
					<span class="text-xs text-muted-foreground">{v.source === 'system' ? 'host' : v.source}{v.sizeBytes ? ` · ${formatBytes(v.sizeBytes)}` : ''} · {formatDateTime(v.installedAt)}</span>
					{#if v.pinnedBy.length > 0}<span class="text-xs text-muted-foreground">Pinned by {v.pinnedBy.join(', ')}</span>{/if}
					{#if v.source !== 'system'}
						<Button
							size="sm"
							variant="ghost"
							class="ml-auto"
							disabled={!driverOn || !canRemoveVersion(v) || removing === v.version}
							title={canRemoveVersion(v) ? undefined : 'A profile pins this version'}
							onclick={() => void remove(v.version)}>Remove</Button
						>
					{/if}
				</li>
			{/each}
		</ul>
	{:else if !systemOnly}
		<p class="text-xs text-muted-foreground">No version installed by the app yet.</p>
	{/if}

	{#if systemOnly}
		<p class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="system-only-note">{SYSTEM_ONLY_TEXT}</p>
	{:else if driverOn}
		<div class="flex flex-wrap items-center gap-2">
			{#if options === null}
				<Button size="sm" variant="outline" onclick={() => void loadVersions()} disabled={loading || installing}>
					{#if loading}<Spinner class="size-3.5" />{:else}<DownloadSimpleIcon class="size-3.5" />{/if}Install a version
				</Button>
			{:else}
				<NativeSelect bind:value={picked} class="w-56" aria-label="{runtime.label} version" disabled={installing}>
					{#each options as o (o.value)}<NativeSelectOption value={o.value}>{o.label}</NativeSelectOption>{/each}
				</NativeSelect>
				<Button size="sm" disabled={busy || installing || !picked} onclick={() => void install()} data-testid="harness-install"><DownloadSimpleIcon class="size-3.5" />Install</Button>
			{/if}
			{#if versionsError}<span class="text-xs text-destructive-text" role="alert">{versionsError}</span>{/if}
		</div>
	{/if}

	{#if job}
		{@const pct = jobProgress(job)}
		<div class="flex flex-col gap-1" data-testid="harness-job" data-state={job.state}>
			<div class="flex items-center gap-2 text-xs">
				<Badge variant={jobBadge(job).variant}>{jobBadge(job).label}</Badge>
				<span class="font-mono text-muted-foreground">{job.version}</span>
				<span class={job.state === 'error' ? 'text-destructive-text' : 'text-muted-foreground'} role={job.state === 'error' ? 'alert' : undefined}>{jobText(job)}</span>
			</div>
			{#if job.state === 'installing'}
				<div class="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Install progress" aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
					<div class="h-full bg-brand transition-[width] {pct === null ? 'w-1/3 animate-pulse' : ''}" style={pct === null ? '' : `width:${pct}%`}></div>
				</div>
			{/if}
		</div>
	{/if}
</div>
