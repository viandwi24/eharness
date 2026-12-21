<script lang="ts">
	import { onDestroy } from 'svelte';
	import CopyIcon from 'phosphor-svelte/lib/Copy';
	import ArrowSquareOutIcon from 'phosphor-svelte/lib/ArrowSquareOut';
	import { api } from '#lib/api/index.js';
	import { ApiError } from '#lib/api/client.js';
	import { copyText } from '#lib/clipboard.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';
	import { isLoginDone, outputTail, type HarnessLogin } from '#lib/harness/model.js';

	/**
	 * The CLI sign-in of one profile, inline in the Connect dialog: one button starts it, then the
	 * link to open (and the code to enter, or a box for the code the browser shows). Polls every
	 * second and tells the parent (`onDone`) how it ended.
	 */
	let { profileId, label, onDone, onCancel }: { profileId: string; label: string; onDone: (state: HarnessLogin['state']) => void; onCancel?: () => void } = $props();

	let session = $state<HarnessLogin | null>(null);
	let starting = $state(false);
	let error = $state('');
	let pasted = $state('');
	let sending = $state(false);
	let expired = $state(false);
	let finished = false;
	// leaving the page mid sign-in stops the CLI login on the server too
	onDestroy(() => {
		const s = session;
		if (s && !expired && !isLoginDone(s.state)) void api.delete('/harness/logins/{loginId}', { params: { loginId: s.id } }).catch(() => {});
	});

	export async function start(): Promise<void> {
		starting = true;
		session = null;
		expired = false;
		finished = false;
		error = '';
		pasted = '';
		try {
			session = await api.post('/harness/profiles/{id}/login', { params: { id: profileId } });
		} catch (e) {
			error = e instanceof Error ? e.message : 'Could not start the sign-in';
		} finally {
			starting = false;
		}
	}

	$effect(() => {
		const s = session;
		if (!s || expired || isLoginDone(s.state)) return;
		const id = s.id;
		const t = setInterval(async () => {
			try {
				const next = await api.get('/harness/logins/{loginId}', { params: { loginId: id } });
				if (session?.id !== id) return;
				session = next;
				error = '';
				if (isLoginDone(next.state) && !finished) {
					finished = true;
					onDone(next.state);
				}
			} catch (e) {
				if (e instanceof ApiError && e.status === 404) {
					expired = true;
					error = 'The sign-in expired. Start it again.';
					return;
				}
				error = e instanceof Error ? e.message : 'Lost the sign-in';
			}
		}, 1000);
		return () => clearInterval(t);
	});

	async function sendCode(e: SubmitEvent): Promise<void> {
		e.preventDefault();
		if (!session || !pasted.trim()) return;
		sending = true;
		try {
			await api.post('/harness/logins/{loginId}/input', { params: { loginId: session.id }, body: { text: pasted.trim() } });
			pasted = '';
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not send the code');
		} finally {
			sending = false;
		}
	}

	export async function cancel(): Promise<void> {
		const s = session;
		session = null;
		if (s && !expired && !isLoginDone(s.state)) {
			try {
				await api.delete('/harness/logins/{loginId}', { params: { loginId: s.id } });
			} catch {
				// it expires by itself
			}
		}
		onCancel?.();
	}

	async function copy(text: string): Promise<void> {
		if (await copyText(text)) toast.success('Copied');
		else toast.error('Could not copy');
	}
</script>

<div class="flex flex-col gap-3" data-testid="harness-login">
	{#if error}<p class="text-sm text-destructive-text" role="alert">{error}</p>{/if}
	{#if !session}
		<Button type="button" onclick={() => void start()} disabled={starting} data-testid="signin-start">
			{#if starting}<Spinner class="size-4" />{/if}{label}
		</Button>
	{:else}
		{#if session.state === 'failed' || session.state === 'cancelled'}
			<p class="text-sm text-destructive-text" role="alert">{session.message ?? (session.state === 'cancelled' ? 'The sign-in was cancelled.' : 'The sign-in failed.')}</p>
			<div><Button type="button" variant="outline" onclick={() => void start()}>Try again</Button></div>
		{:else if session.state === 'succeeded'}
			<p class="text-sm text-success-text">Signed in.</p>
		{:else}
			{#if session.url}
				<div>
					<Button href={session.url} target="_blank" rel="noopener noreferrer" data-testid="signin-open"><ArrowSquareOutIcon class="size-4" />Open the sign-in page</Button>
				</div>
				<p class="text-xs text-muted-foreground">Sign in there, then come back here. This ends by itself after 10 minutes.</p>
			{:else}
				<p class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner class="size-4" />Preparing the sign-in…</p>
			{/if}
			{#if session.code}
				<div class="flex items-center gap-2">
					<span class="text-sm text-muted-foreground">Enter this code:</span>
					<span class="rounded-md border border-border bg-muted px-3 py-1.5 font-mono text-base tracking-wider" data-testid="login-code">{session.code}</span>
					<Button type="button" size="sm" variant="outline" onclick={() => void copy(session!.code!)}><CopyIcon class="size-3.5" />Copy</Button>
				</div>
			{/if}
			{#if session.expectsPastedCode}
				<form onsubmit={sendCode} class="flex flex-col gap-1.5">
					<label for="login-paste" class="text-sm font-medium">Paste the code the browser shows</label>
					<div class="flex gap-2">
						<Input id="login-paste" bind:value={pasted} autocomplete="off" class="font-mono text-xs" />
						<Button type="submit" disabled={sending || !pasted.trim()}>Send</Button>
					</div>
				</form>
			{/if}
			{#if session.output.trim() && !session.url}
				<pre class="max-h-32 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap" aria-label="CLI output">{outputTail(session.output, 6)}</pre>
			{/if}
			<div><Button type="button" variant="ghost" size="sm" onclick={() => void cancel()}>Cancel</Button></div>
		{/if}
	{/if}
</div>
