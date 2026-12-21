<script lang="ts">
	// Who may use an agent that runs on a runtime profile. Saved on change.
	import { onMount } from 'svelte';
	import { api } from '#lib/api/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { NativeSelect, NativeSelectOption } from '#lib/components/ui/native-select/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';

	type Who = 'owner' | 'staff' | 'everyone';
	let who = $state<Who | null>(null);
	let busy = $state(false);

	onMount(async () => {
		try {
			who = (await api.get('/settings')).runtimeAgentsFor;
		} catch {
			who = null;
		}
	});

	async function change(next: Who): Promise<void> {
		const before = who;
		who = next;
		busy = true;
		try {
			await api.patch('/settings', { body: { runtimeAgentsFor: next } });
			toast.success('Saved');
		} catch (e) {
			who = before;
			toast.error(e instanceof Error ? e.message : 'Could not save');
		} finally {
			busy = false;
		}
	}
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>Runtime agents</Card.Title>
		<Card.Description>Who can use an agent that runs on a runtime profile (Claude Code, Codex and the like).</Card.Description>
	</Card.Header>
	<Card.Content>
		<label class="flex flex-col gap-1.5 text-sm">
			<span class="font-medium">People who can use runtime agents</span>
			<NativeSelect value={who ?? 'everyone'} disabled={who === null || busy} onchange={(e) => void change((e.currentTarget as HTMLSelectElement).value as Who)} aria-label="People who can use runtime agents" class="max-w-80">
				<NativeSelectOption value="owner">Owner only</NativeSelectOption>
				<NativeSelectOption value="staff">Owner and admins</NativeSelectOption>
				<NativeSelectOption value="everyone">Everyone</NativeSelectOption>
			</NativeSelect>
			<span class="text-xs text-muted-foreground">
				Runtime agents run on a CLI that uses this app's tools, with the same approvals and permissions. The CLI's own tools (shell, files) are off unless the runtime's settings turn them on. Default: everyone, like any model provider.
			</span>
		</label>
	</Card.Content>
</Card.Root>
