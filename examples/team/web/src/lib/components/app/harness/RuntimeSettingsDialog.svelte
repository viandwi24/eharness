<script lang="ts">
	import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
	import { api } from '#lib/api/index.js';
	import CliModelSelect from './CliModelSelect.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Collapsible from '#lib/components/ui/collapsible/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { NativeSelect, NativeSelectOption } from '#lib/components/ui/native-select/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { conflictText, defaultVersion, permissionHelp, sandboxHelp, versionOf, versionOptions, type HarnessOverview, type HarnessProfile, type HarnessRuntime, type VersionOption } from '#lib/harness/model.js';

	/**
	 * The settings of one account. Everything is optional and collapsed under Advanced: nothing here
	 * has to be touched to use a runtime.
	 */
	let {
		open = $bindable(false),
		runtime,
		profile,
		sandbox,
		onChanged
	}: { open: boolean; runtime: HarnessRuntime; profile: HarnessProfile; sandbox: HarnessOverview['sandbox']; onChanged: () => Promise<void> | void } = $props();

	const s = (key: string): unknown => profile.settings[key];
	const str = (key: string): string => (typeof s(key) === 'string' ? (s(key) as string) : '');
	const num = (v: unknown): string => (typeof v === 'number' ? String(v) : '');
	const minutes = (v: unknown, fallback: number): string => String(typeof v === 'number' ? Math.round(v / 60_000) : fallback);

	/* the form starts from the account as it is when the dialog opens (the card re-mounts it after a save) */
	// svelte-ignore state_referenced_locally
	let name = $state(profile.label);
	// svelte-ignore state_referenced_locally
	let enabled = $state(profile.enabled);
	let model = $state<string | null>(str('model') || null);
	// svelte-ignore state_referenced_locally
	let version = $state(versionOf(profile));
	let permission = $state(str('permissionMode') || 'read-only');
	let cliTools = $state(str('cliTools') || 'default');
	let folderMode = $state(((s('workdir') as { mode?: string } | undefined)?.mode ?? 'per-session') as string);
	let folderPath = $state((s('workdir') as { path?: string } | undefined)?.path ?? '');
	let sandboxMode = $state(str('sandbox') || 'none');
	let unsandboxedFull = $state(s('allowUnsandboxedFull') === true);
	let maxTurns = $state(num(s('maxTurns')));
	let maxUsd = $state(num(s('maxUsdPerRun')));
	let timeoutMin = $state(minutes(s('timeoutMs'), 30));
	let idleMin = $state(minutes(s('idleTimeoutMs'), 5));
	let saving = $state(false);
	let error = $state('');

	// versions: the ones on the host, and any the registry offers (loaded on demand)
	let registry = $state<VersionOption[] | null>(null);
	let loadingVersions = $state(false);
	let pick = $state('');
	let installing = $state(false);
	const installedVersions = $derived(runtime.installed.map((i) => i.version));
	// a host login runs the host binary: the server accepts only "system" for it
	const systemOnly = $derived(profile.settings.authMethod === 'system');
	const versionChoices = $derived(systemOnly ? ['system'] : [...(runtime.system ? ['system'] : []), ...installedVersions, ...(installedVersions.includes(version) || version === 'system' ? [] : [version])]);
	const canInstall = $derived(runtime.installer !== 'system-only');

	async function loadVersions(): Promise<void> {
		loadingVersions = true;
		try {
			const r = await api.get('/harness/runtimes/{runtime}/versions', { params: { runtime: runtime.id } });
			registry = versionOptions(r.versions, r.tags);
			pick = defaultVersion(registry);
		} catch (e) {
			error = e instanceof Error ? e.message : 'Could not load the versions';
		} finally {
			loadingVersions = false;
		}
	}
	async function installPicked(): Promise<void> {
		if (!pick) return;
		installing = true;
		try {
			await api.post('/harness/runtimes/{runtime}/install', { params: { runtime: runtime.id }, body: { version: pick } });
			toast.success(`Installing ${pick}. It shows up in the list when it is done.`);
			await onChanged();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not start the install');
		} finally {
			installing = false;
		}
	}

	const numOrNull = (v: string): number | null => (v.trim() === '' ? null : Number(v));

	async function save(e: SubmitEvent): Promise<void> {
		e.preventDefault();
		error = '';
		saving = true;
		try {
			await api.patch('/harness/profiles/{id}', {
				params: { id: profile.id },
				body: {
					label: name.trim(),
					enabled,
					settings: {
						model,
						version,
						permissionMode: permission,
						cliTools: runtime.capabilities.cliTools && cliTools !== 'default' ? cliTools : null,
						workdir: folderMode === 'fixed' ? { mode: 'fixed', path: folderPath.trim() } : { mode: folderMode },
						sandbox: sandboxMode,
						allowUnsandboxedFull: unsandboxedFull,
						maxTurns: runtime.capabilities.maxTurns ? numOrNull(maxTurns) : null,
						maxUsdPerRun: runtime.capabilities.budgetFlag ? numOrNull(maxUsd) : null,
						timeoutMs: Math.max(1, Number(timeoutMin) || 30) * 60_000,
						idleTimeoutMs: Math.max(1, Number(idleMin) || 5) * 60_000
					}
				}
			});
			toast.success('Saved');
			open = false;
			await onChanged();
		} catch (err) {
			error = conflictText(err, 'Could not save');
		} finally {
			saving = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content elevation="floating" class="flex max-h-[90svh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
		<Dialog.Header class="border-b border-border px-5 py-4 pr-12">
			<Dialog.Title>{profile.label} settings</Dialog.Title>
			<Dialog.Description>You do not need to change anything here.</Dialog.Description>
		</Dialog.Header>
		<form id="runtime-settings" onsubmit={save} class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4" data-testid="runtime-settings">
			<Field.Field>
				<Field.Label for="rs-name">Name</Field.Label>
				<Input id="rs-name" bind:value={name} maxlength={80} placeholder={runtime.label} />
			</Field.Field>
			<Field.Field orientation="horizontal">
				<Field.Content>
					<Field.Label for="rs-enabled">Enabled</Field.Label>
					<Field.Description>A disabled account cannot be used.</Field.Description>
				</Field.Content>
				<Switch id="rs-enabled" bind:checked={enabled} aria-label="Enabled" />
			</Field.Field>
			<Collapsible.Root>
				<Collapsible.Trigger class="flex items-center gap-1.5 text-sm font-medium" data-testid="advanced-toggle">
					<CaretDownIcon class="size-4" />Advanced
				</Collapsible.Trigger>
				<Collapsible.Content class="mt-4 flex flex-col gap-5" data-testid="advanced">
					<Field.Field>
						<Field.Label for="rs-model">Model</Field.Label>
						<CliModelSelect id="rs-model" models={runtime.models} bind:value={model} required={runtime.defaultModel !== undefined} />
						<Field.Description>Used when an agent does not pick one itself.</Field.Description>
					</Field.Field>
					<Field.Field>
						<Field.Label for="rs-version">Version</Field.Label>
						<NativeSelect id="rs-version" bind:value={version} class="w-full">
							{#each versionChoices as v (v)}<NativeSelectOption value={v}>{v === 'system' ? `The one on this server (${runtime.system?.version ?? 'system'})` : v}</NativeSelectOption>{/each}
						</NativeSelect>
						{#if canInstall && !systemOnly}
							<div class="mt-1 flex flex-wrap items-center gap-2">
								{#if registry === null}
									<Button type="button" size="sm" variant="outline" onclick={() => void loadVersions()} disabled={loadingVersions}>{#if loadingVersions}<Spinner class="size-3.5" />{/if}Pin another version…</Button>
								{:else}
									<NativeSelect bind:value={pick} class="w-48" aria-label="Version to install">
										{#each registry as o (o.value)}<NativeSelectOption value={o.value}>{o.label}</NativeSelectOption>{/each}
									</NativeSelect>
									<Button type="button" size="sm" disabled={installing || !pick} onclick={() => void installPicked()}>Install</Button>
								{/if}
							</div>
						{/if}
					</Field.Field>
					<Field.Field>
						<Field.Label for="rs-permission">What it may do</Field.Label>
						<NativeSelect id="rs-permission" bind:value={permission} class="w-full">
							<NativeSelectOption value="read-only">Read only</NativeSelectOption>
							<NativeSelectOption value="edit">Edit files</NativeSelectOption>
							<NativeSelectOption value="full">Full access</NativeSelectOption>
						</NativeSelect>
						<Field.Description>{permissionHelp(runtime.id, permission)}</Field.Description>
					</Field.Field>
					{#if runtime.capabilities.cliTools}
						<Field.Field>
							<Field.Label for="rs-clitools">The CLI's own tools</Field.Label>
							<NativeSelect id="rs-clitools" bind:value={cliTools} class="w-full">
								<NativeSelectOption value="default">This app's tools only (recommended)</NativeSelectOption>
								<NativeSelectOption value="read">Also reading and searching files</NativeSelectOption>
								<NativeSelectOption value="all">All of them (shell, edits)</NativeSelectOption>
							</NativeSelect>
							<Field.Description>An agent on this runtime uses the app's own tools (files, library, memory, connectors) with the app's approvals. The CLI's built-in tools stay off unless you allow them here.</Field.Description>
						</Field.Field>
					{/if}
					{#if permission === 'full' && sandboxMode !== 'os'}
						<Field.Field orientation="horizontal">
							<Field.Content>
								<Field.Label for="rs-unsandboxed">Allow full access without a sandbox</Field.Label>
								<Field.Description>Without the OS sandbox the CLI can touch anything this server can.</Field.Description>
							</Field.Content>
							<Switch id="rs-unsandboxed" bind:checked={unsandboxedFull} aria-label="Allow full access without a sandbox" />
						</Field.Field>
					{/if}
					<Field.Field>
						<Field.Label for="rs-folder">Working folder</Field.Label>
						<NativeSelect id="rs-folder" bind:value={folderMode} class="w-full">
							<NativeSelectOption value="per-session">A new folder for each chat</NativeSelectOption>
							<NativeSelectOption value="per-run">A new folder for each run</NativeSelectOption>
							<NativeSelectOption value="fixed">One fixed folder</NativeSelectOption>
						</NativeSelect>
						{#if folderMode === 'fixed'}<Input bind:value={folderPath} placeholder="/path/on/this/server" class="font-mono text-xs" aria-label="Folder path" />{/if}
					</Field.Field>
					<Field.Field>
						<Field.Label for="rs-sandbox">Sandbox</Field.Label>
						<NativeSelect id="rs-sandbox" bind:value={sandboxMode} class="w-full">
							<NativeSelectOption value="none">Off</NativeSelectOption>
							<NativeSelectOption value="os" disabled={!sandbox.ok}>On (OS sandbox)</NativeSelectOption>
						</NativeSelect>
						<Field.Description data-testid="sandbox-help">{sandboxHelp(sandbox)}</Field.Description>
					</Field.Field>
					<div class="grid grid-cols-2 gap-3">
						{#if runtime.capabilities.maxTurns}
							<Field.Field>
								<Field.Label for="rs-turns">Most steps per run</Field.Label>
								<Input id="rs-turns" type="number" min="1" bind:value={maxTurns} placeholder="No limit" />
							</Field.Field>
						{/if}
						{#if runtime.capabilities.budgetFlag}
							<Field.Field>
								<Field.Label for="rs-usd">Most cost per run (USD)</Field.Label>
								<Input id="rs-usd" type="number" min="0" step="0.01" bind:value={maxUsd} placeholder="No limit" />
							</Field.Field>
						{/if}
						<Field.Field>
							<Field.Label for="rs-timeout">Stop after (minutes)</Field.Label>
							<Input id="rs-timeout" type="number" min="1" bind:value={timeoutMin} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="rs-idle">Stop when silent for (minutes)</Field.Label>
							<Input id="rs-idle" type="number" min="1" bind:value={idleMin} />
						</Field.Field>
					</div>
				</Collapsible.Content>
			</Collapsible.Root>
			{#if error}<p class="text-sm text-destructive-text" role="alert">{error}</p>{/if}
		</form>
		<Dialog.Footer class="border-t border-border px-5 py-3">
			<Button type="button" variant="ghost" onclick={() => (open = false)}>Cancel</Button>
			<Button type="submit" form="runtime-settings" disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
