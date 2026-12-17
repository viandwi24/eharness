<script lang="ts">
	// People who can ask an agent for files in a chat (a PDF, slides, a spreadsheet). Saved on change.
	import { onMount } from 'svelte';
	import { api } from '#lib/api/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { NativeSelect, NativeSelectOption } from '#lib/components/ui/native-select/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';

	type Who = 'staff' | 'members' | 'everyone';
	let who = $state<Who | null>(null);
	let busy = $state(false);

	onMount(async () => {
		try {
			who = (await api.get('/settings')).chatFilesFor;
		} catch {
			who = null;
		}
	});

	async function change(next: Who): Promise<void> {
		const before = who;
		who = next;
		busy = true;
		try {
			await api.patch('/settings', { body: { chatFilesFor: next } });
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
		<Card.Title>Files in chats</Card.Title>
		<Card.Description>Who can ask an agent for a PDF, slides, a spreadsheet or any file in a chat.</Card.Description>
	</Card.Header>
	<Card.Content>
		<label class="flex flex-col gap-1.5 text-sm">
			<span class="font-medium">People who can ask for files</span>
			<NativeSelect value={who ?? 'members'} disabled={who === null || busy} onchange={(e) => void change((e.currentTarget as HTMLSelectElement).value as Who)} aria-label="People who can ask for files" class="max-w-80">
				<NativeSelectOption value="staff">Owner and admins only</NativeSelectOption>
				<NativeSelectOption value="members">Owner, admins and members</NativeSelectOption>
				<NativeSelectOption value="everyone">Owner, admins, members and guests</NativeSelectOption>
			</NativeSelect>
			<span class="text-xs text-muted-foreground">
				Members and guests get their files made and sent from one outputs folder of that chat (<code>/library/outputs/&lt;chat&gt;/</code>) only; they cannot read or send anything else of the library. Owners and admins are never limited.
			</span>
		</label>
	</Card.Content>
</Card.Root>
