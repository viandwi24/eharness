<script lang="ts">
	import CopyIcon from 'phosphor-svelte/lib/Copy';
	import ArrowSquareOutIcon from 'phosphor-svelte/lib/ArrowSquareOut';
	import { api } from '#lib/api/index.js';
	import { ApiError } from '#lib/api/client.js';
	import { copyText } from '#lib/clipboard.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { toast } from '#lib/components/ui/sonner/index.js';
	import { isLoginDone, loginBadge, outputTail, type HarnessLogin } from '#lib/harness/model.js';

	/**
	 * Drives a CLI login session: open the link, copy the code or paste the code the browser shows,
	 * polls every second until the session ends, then tells the parent (`onDone`) so it can run Check.
	 */
	let { open = $bindable(false), profileId, profileLabel, onDone }: { open: boolean; profileId: string; profileLabel: string; onDone: (state: HarnessLogin['state']) => void } = $props();

	let session = $state<HarnessLogin | null>(null);
	let error = $state('');
	let pasted = $state('');
	let sending = $state(false);
	let started = false;
	/** The server forgot the session (it expired or the server restarted): polling stops. */
	let expired = $state(false);

	async function start(): Promise<void> {
		session = null;
		expired = false;
		error = '';
		pasted = '';
		try {
			session = await api.post('/harness/profiles/{id}/login', { params: { id: profileId } });
		} catch (e) {
			error = e instanceof Error ? e.message : 'Could not start the login';
		}
	}

	// start when opened, poll while the session runs
	$effect(() => {
		if (open && !started) {
			started = true;
			void start();
		}
		if (!open) started = false;
	});
	$effect(() => {
		const s = session;
		if (!open || !s || expired || isLoginDone(s.state)) return;
		const id = s.id;
		const t = setInterval(async () => {
			try {
				const next = await api.get('/harness/logins/{loginId}', { params: { loginId: id } });
				if (session?.id !== id) return;
				session = next;
				if (isLoginDone(next.state)) onDone(next.state);
			} catch (e) {
				if (e instanceof ApiError && e.status === 404) {
					expired = true;
					error = 'The login session expired. Close this and start the login again.';
					return;
				}
				error = e instanceof Error ? e.message : 'Lost the login session';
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

	async function cancel(): Promise<void> {
		const s = session;
		open = false;
		if (s && !expired && !isLoginDone(s.state)) {
			try {
				await api.delete('/harness/logins/{loginId}', { params: { loginId: s.id } });
			} catch {
				// it expires by itself
			}
		}
	}

	async function copy(text: string): Promise<void> {
		if (await copyText(text)) toast.success('Copied');
		else toast.error('Could not copy');
	}
</script>

<Dialog.Root bind:open onOpenChange={(o) => !o && void cancel()}>
	<Dialog.Content elevation="floating" class="flex max-h-[90svh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
		<Dialog.Header class="border-b border-border px-5 py-4 pr-12">
			<Dialog.Title>Log in: {profileLabel}</Dialog.Title>
			<Dialog.Description>Sign in with the vendor in your browser. The session ends after 10 minutes.</Dialog.Description>
		</Dialog.Header>
		<div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4" data-testid="harness-login">
			{#if error}<p class="text-sm text-destructive-text" role="alert">{error}</p>{/if}
			{#if !session && !error}
				<p class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner class="size-4" />Starting…</p>
			{/if}
			{#if session}
				{@const badge = loginBadge(session.state)}
				<div class="flex items-center gap-2 text-sm">
					<Badge variant={badge.variant}>{badge.label}</Badge>
					{#if session.message}<span class={session.state === 'failed' ? 'text-destructive-text' : 'text-muted-foreground'}>{session.message}</span>{/if}
				</div>
				{#if session.url}
					<a href={session.url} target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1.5 break-all text-sm text-brand-text underline underline-offset-2"><ArrowSquareOutIcon class="size-4 shrink-0" />Open the sign-in page</a>
				{/if}
				{#if session.code}
					<div class="flex items-center gap-2">
						<span class="rounded-md border border-border bg-muted px-3 py-1.5 font-mono text-base tracking-wider" data-testid="login-code">{session.code}</span>
						<Button type="button" size="sm" variant="outline" onclick={() => void copy(session!.code!)}><CopyIcon class="size-3.5" />Copy</Button>
					</div>
				{/if}
				{#if session.expectsPastedCode && !isLoginDone(session.state)}
					<form onsubmit={sendCode} class="flex flex-col gap-1.5">
						<label for="login-paste" class="text-sm font-medium">Paste the code the browser shows</label>
						<div class="flex gap-2">
							<Input id="login-paste" bind:value={pasted} autocomplete="off" class="font-mono text-xs" />
							<Button type="submit" disabled={sending || !pasted.trim()}>Send</Button>
						</div>
					</form>
				{/if}
				{#if session.output.trim()}
					<pre class="max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap" aria-label="CLI output">{outputTail(session.output)}</pre>
				{/if}
			{/if}
		</div>
		<Dialog.Footer class="border-t border-border px-5 py-3">
			{#if expired || (session && isLoginDone(session.state))}
				<Button type="button" onclick={() => (open = false)}>Close</Button>
			{:else}
				<Button type="button" variant="ghost" onclick={() => void cancel()}>Cancel</Button>
			{/if}
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
