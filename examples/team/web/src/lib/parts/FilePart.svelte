<script lang="ts">
	import { fetchLibraryBlob } from '#lib/api/index.js';
	import { Attachment, AttachmentInfo, AttachmentPreview, Attachments } from '#lib/components/ai/attachments/index.js';
	import { libraryPathOf } from '#lib/chat/library-url.js';
	import type { PartView } from './map.js';
	import { inView } from './in-view.js';

	let { views }: { views: Extract<PartView, { kind: 'file' }>[] } = $props();

	// An uploaded file is stored as a `library:` reference; an <img> cannot load it (nor send the
	// bearer token), so images and PDFs are fetched with the token and shown from a blob URL.
	let blobs = $state<Record<string, string>>({});

	const requested = new Set<string>();
	let destroyed = false;
	/** Images are fetched only once the attachments are scrolled near. */
	let seen = $state(false);

	$effect(() => {
		if (!seen) return;
		for (const f of views) {
			const path = libraryPathOf(f.url);
			if (path === undefined || !f.mediaType.startsWith('image/') || requested.has(f.url)) continue;
			requested.add(f.url);
			fetchLibraryBlob(path, { inline: true })
				.then((blob) => {
					if (!destroyed) blobs[f.url] = URL.createObjectURL(blob);
				})
				.catch(() => {
					// the file is gone or unreachable: the card keeps its icon
				});
		}
	});

	$effect(() => () => {
		destroyed = true;
		for (const url of Object.values(blobs)) URL.revokeObjectURL(url);
	});

	/** Where a click opens the file: a library file in Files, a web link as itself; inline data has no page. */
	function openHref(url: string): string | undefined {
		const path = libraryPathOf(url);
		if (path !== undefined) return `/files?path=${encodeURIComponent(path)}`;
		return /^https?:\/\//i.test(url) ? url : undefined;
	}

	const shownUrl = (url: string): string | undefined => (libraryPathOf(url) === undefined ? url : blobs[url]);
</script>

<div use:inView={() => (seen = true)}>
<Attachments variant="inline">
	{#each views as f (f.key)}
		{@const href = openHref(f.url)}
		{#if href}
			<!-- a file handed over in the chat opens where it lives (Files, or its own link) -->
			<a {href} target={libraryPathOf(f.url) === undefined ? '_blank' : undefined} rel="noopener noreferrer" class="rounded-lg transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" title="Open {f.filename ?? 'file'}" data-testid="file-open">
				<Attachment data={{ type: 'file', id: f.key, url: shownUrl(f.url) ?? '', mediaType: f.mediaType, filename: f.filename }}>
					<AttachmentPreview />
					<AttachmentInfo />
				</Attachment>
			</a>
		{:else}
			<Attachment data={{ type: 'file', id: f.key, url: shownUrl(f.url) ?? '', mediaType: f.mediaType, filename: f.filename }}>
				<AttachmentPreview />
				<AttachmentInfo />
			</Attachment>
		{/if}
	{/each}
</Attachments>
</div>
