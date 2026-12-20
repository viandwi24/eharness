<script lang="ts">
	import AsteriskIcon from 'phosphor-svelte/lib/Asterisk';
	import OpenAiLogoIcon from 'phosphor-svelte/lib/OpenAiLogo';
	import SparkleIcon from 'phosphor-svelte/lib/Sparkle';
	import TerminalWindowIcon from 'phosphor-svelte/lib/TerminalWindow';
	import { brandOf } from '#lib/harness/model.js';

	/** A round mark per runtime in the vendor's colour (the app has no brand assets, so an icon stands in). */
	let { runtime, class: className = '' }: { runtime: string; class?: string } = $props();
	const accent = $derived(brandOf(runtime).accent);
</script>

<span class="inline-flex size-10 shrink-0 items-center justify-center rounded-xl text-white {className}" style="background:{accent}" aria-hidden="true">
	{#if runtime === 'claude-code'}<AsteriskIcon class="size-6" weight="bold" />
	{:else if runtime === 'codex'}<OpenAiLogoIcon class="size-6" />
	{:else if runtime === 'antigravity'}<SparkleIcon class="size-6" weight="fill" />
	{:else}<TerminalWindowIcon class="size-6" />{/if}
</span>
