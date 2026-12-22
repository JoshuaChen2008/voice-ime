<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import { Input } from '@epicenter/ui/input';
	import { Switch } from '@epicenter/ui/switch';
	import { untrack } from 'svelte';
	import { rpc } from '$lib/query';
	import type { DictionaryStore } from '$lib/services/isomorphic/dictionary/schema';

	let { store, close }: { store: DictionaryStore; close: () => void } =
		$props();
	let draft = $state(untrack(() => ({ ...store.settings })));
	let error = $state(false);
	async function save(event: SubmitEvent) {
		event.preventDefault();
		const result = await rpc.dictionary.updateSettings.execute({
			...draft,
			autoExtractBatchSize: Number(draft.autoExtractBatchSize),
			autoEnableConfidence: Number(draft.autoEnableConfidence),
		});
		error = !!result.error;
		if (!error) close();
	}
</script>

<Dialog.Root
	open
	onOpenChange={(open) => {
		if (!open) close();
	}}
>
	<Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-xl">
		<Dialog.Header>
			<Dialog.Title>Dictionary settings</Dialog.Title>
			<Dialog.Description
				>Extraction sends transcript text and dictionary terms to your custom
				completion gateway.</Dialog.Description
			>
		</Dialog.Header>
		<form class="space-y-4 text-sm" onsubmit={save}>
			<label class="flex items-center justify-between gap-4"
				><span>Use enabled terms in transformations</span><Switch
					bind:checked={draft.autoInject}
				/></label
			>
			<label class="flex items-center justify-between gap-4"
				><span>Extract automatically after 30 seconds of inactivity</span
				><Switch bind:checked={draft.autoExtractEnabled} /></label
			>
			<div class="grid gap-3 sm:grid-cols-2">
				<label class="grid gap-1.5"
					><span>Minimum new recordings</span><Input
						type="number"
						required
						min="1"
						max="100"
						step="1"
						bind:value={draft.autoExtractBatchSize}
					/></label
				>
				<label class="grid gap-1.5"
					><span>Auto-enable confidence</span><Input
						type="number"
						required
						min="0.55"
						max="1"
						step="0.01"
						bind:value={draft.autoEnableConfidence}
					/></label
				>
			</div>
			<p class="text-muted-foreground">
				Terms below 0.55 are discarded. Other terms below the threshold start
				disabled.
			</p>
			<label class="grid gap-1.5"
				><span>Extractor model</span><Input
					bind:value={draft.extractorModel}
					placeholder="Use the active custom model"
				/></label
			>
			<label class="grid gap-1.5"
				><span>Extractor base URL</span><Input
					type="url"
					bind:value={draft.extractorBaseUrl}
					placeholder="Use the custom gateway URL"
				/></label
			>
			<p class="text-muted-foreground">
				The extractor uses your Custom API key. Only enter a trusted URL.
			</p>
			<section class="space-y-2 border-t pt-4">
				<h3 class="font-medium">Blocklist</h3>
				{#each store.blocklist as term (term)}
					<div class="flex items-center justify-between gap-2">
						<span data-no-translate class="break-all">{term}</span>
						<Button
							size="sm"
							variant="outline"
							onclick={async () => {
								error = !!(await rpc.dictionary.unblockTerm.execute(term))
									.error;
							}}>Unblock</Button
						>
					</div>
				{:else}
					<p class="text-muted-foreground">No blocked terms.</p>
				{/each}
			</section>
			{#if error}<p role="alert" class="text-destructive">
					Could not update the dictionary.
				</p>{/if}
			<Dialog.Footer>
				<Button variant="outline" onclick={close}>Cancel</Button>
				<Button type="submit">Save</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
