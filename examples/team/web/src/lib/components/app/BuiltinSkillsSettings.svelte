<script lang="ts">
	// Built-in skills (documents, browsing): every agent has them without setup. Saved on change.
	import { onMount } from 'svelte';
	import { api } from '#lib/api/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';

	let on = $state<boolean | null>(null);
	let busy = $state(false);

	onMount(async () => {
		try {
			on = (await api.get('/settings')).builtinSkills;
		} catch {
			on = null;
		}
	});

	async function change(next: boolean): Promise<void> {
		const before = on;
		on = next;
		busy = true;
		try {
			await api.patch('/settings', { body: { builtinSkills: next } });
			toast.success(next ? 'Every agent has the built-in skills' : 'Built-in skills are off');
		} catch (e) {
			on = before;
			toast.error(e instanceof Error ? e.message : 'Could not save');
		} finally {
			busy = false;
		}
	}
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>Skills</Card.Title>
		<Card.Description>Playbooks every agent can open when a task calls for them.</Card.Description>
	</Card.Header>
	<Card.Content>
		<label class="flex items-start gap-3">
			<Switch checked={on === true} disabled={on === null || busy} onCheckedChange={(v) => void change(v)} class="mt-0.5" aria-label="Built-in skills for every agent" />
			<span class="flex flex-col gap-0.5 text-sm">
				<span class="font-medium">Built-in skills for every agent</span>
				<span class="text-xs text-muted-foreground">
					<strong>documents</strong> (PDF reports, slides, Word, PowerPoint, Excel, charts: make, check, deliver) and <strong>browsing</strong> (search first, read, act carefully, ask you for logins, cite sources). They come with the app and follow its version. Off: agents only have the skills of the library and of connectors.
				</span>
			</span>
		</label>
	</Card.Content>
</Card.Root>
