<script lang="ts">
	import { Input } from '#lib/components/ui/input/index.js';
	import { NativeSelect, NativeSelectOption } from '#lib/components/ui/native-select/index.js';
	import { CUSTOM_MODEL, DEFAULT_MODEL_LABEL, modelChoice } from '#lib/harness/model.js';

	/**
	 * The CLI model of a runtime: its documented models in a list, "Default (the CLI decides)" first
	 * (left out when the CLI needs one, `required`), and "Other…" for any value the CLI accepts.
	 */
	let {
		models,
		value = $bindable(null),
		required = false,
		id = undefined,
		disabled = false
	}: { models: readonly { id: string; label: string }[]; value: string | null; required?: boolean; id?: string | undefined; disabled?: boolean } = $props();

	// svelte-ignore state_referenced_locally
	let custom = $state(modelChoice(models, value).custom);
	// svelte-ignore state_referenced_locally
	let select = $state(modelChoice(models, value).select);

	function onSelect(e: Event): void {
		const v = (e.currentTarget as HTMLSelectElement).value;
		select = v;
		if (v === CUSTOM_MODEL) value = custom.trim() || null;
		else value = v === '' ? null : v;
	}
	function onCustom(): void {
		value = custom.trim() || null;
	}
</script>

<div class="flex flex-col gap-2">
	<NativeSelect {id} value={select} onchange={onSelect} {disabled} class="w-full" aria-label="Model" data-testid="cli-model">
		{#if !required}<NativeSelectOption value="">{DEFAULT_MODEL_LABEL}</NativeSelectOption>{/if}
		{#each models as m (m.id)}<NativeSelectOption value={m.id}>{m.label}</NativeSelectOption>{/each}
		<NativeSelectOption value={CUSTOM_MODEL}>Other…</NativeSelectOption>
	</NativeSelect>
	{#if select === CUSTOM_MODEL}
		<Input bind:value={custom} oninput={onCustom} {disabled} placeholder="Model name, as the CLI accepts it" class="font-mono text-xs" aria-label="Custom model" />
	{/if}
</div>
