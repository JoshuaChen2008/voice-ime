<script module lang="ts">
	import type {
		HotwordCategory,
		HotwordEntry,
	} from '$lib/services/isomorphic/dictionary/schema';
	export const categories: Record<HotwordCategory, string> = {
		general: 'General',
		tech: 'Technical',
		person: 'Person',
		product: 'Product',
		correction: 'Correction',
	};
</script>

<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import { Input } from '@epicenter/ui/input';
	import { Switch } from '@epicenter/ui/switch';
	import { untrack } from 'svelte';
	import { rpc } from '$lib/query';
	import { normalize } from '$lib/services/isomorphic/dictionary/schema';

	let { entry, onClose }: { entry?: HotwordEntry; onClose?: () => void } =
		$props();
	const initial = untrack(() => entry);
	let term = $state(initial?.term ?? '');
	let aliases = $state(initial?.aliases.join(', ') ?? '');
	let note = $state(initial?.note ?? '');
	let category = $state<HotwordCategory>(initial?.category ?? 'general');
	let enabled = $state(initial?.enabled ?? true);
	let pinned = $state(initial?.pinned ?? false);
	let saving = $state(false);
	let error = $state('');

	function aliasEvidenceFor(alias: string) {
		return entry?.aliasEvidence?.find(
			(ev) => normalize(ev.alias) === normalize(alias),
		);
	}

	async function toggleAliasAutoApply(alias: string, checked: boolean) {
		if (!entry) return;
		const res = await rpc.dictionary.setAliasAutoApply.execute({
			entryId: entry.id,
			alias,
			autoApply: checked,
		});
		if (res.error) error = 'Could not save this term.';
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		if (saving || !term.trim()) return;
		saving = true;
		const fields = {
			term: term.trim(),
			aliases: aliases.split(/[,，、]/),
			category,
			note: note.trim(),
		};
		const result = entry
			? await rpc.dictionary.updateEntry.execute({
					id: entry.id,
					...fields,
					enabled,
					pinned,
				})
			: await rpc.dictionary.upsertEntry.execute({
					...fields,
					allowUpdate: false,
				});
		saving = false;
		if (result.error) {
			error =
				result.error.message === 'This term already exists.'
					? result.error.message
					: 'Could not save this term.';
			return;
		}
		error = term = aliases = note = '';
		category = 'general';
		onClose?.();
	}
</script>

<form class="space-y-3 text-sm" onsubmit={save}>
	<div
		class={entry
			? 'grid gap-3'
			: 'grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1.3fr_auto_1fr_auto]'}
	>
		<label class="grid gap-1.5"
			><span>Term</span><Input
				required
				bind:value={term}
				placeholder="Correct spelling"
			/></label
		>
		<label class="grid gap-1.5"
			><span>Aliases</span><Input
				bind:value={aliases}
				placeholder="Separate with commas or 、"
			/></label
		>
		<label class="grid gap-1.5"
			><span>Category</span>
			<select
				class="border-input bg-background h-9 rounded-md border px-3 shadow-xs"
				bind:value={category}
			>
				{#each Object.entries(categories) as [key, label]}
					<option value={key}>{label}</option>
				{/each}
			</select>
		</label>
		<label class="grid gap-1.5"
			><span>Note</span><Input
				bind:value={note}
				placeholder="Optional context"
			/></label
		>
		{#if entry}
			<div class="flex flex-wrap items-center gap-6">
				<label class="flex items-center gap-2"
					><Switch bind:checked={enabled} /><span>Enabled</span></label
				>
				<label class="flex items-center gap-2"
					><Switch bind:checked={pinned} /><span>Pinned</span></label
				>
				<div class="text-muted-foreground flex gap-2 text-xs">
					<span>Edit votes: {entry.userVotes ?? 0}</span>
					<span>·</span>
					<span>Rejections: {entry.rejections ?? 0}</span>
				</div>
			</div>
			{#if entry.aliases.length > 0}
				<div class="space-y-2 rounded-md border p-2.5">
					<div class="text-xs font-medium">Per-alias auto-apply rules</div>
					{#each entry.aliases as alias (alias)}
						{@const ev = aliasEvidenceFor(alias)}
						<div class="flex items-center justify-between gap-2 text-xs">
							<div class="flex items-center gap-1.5">
								<span data-no-translate class="font-medium">{alias}</span>
								<span class="text-muted-foreground">→</span>
								<span data-no-translate>{entry.term}</span>
								{#if ev?.userVotes}
									<Badge variant="outline">{ev.userVotes} edits</Badge>
								{/if}
								{#if ev?.rejections}
									<Badge variant="outline">{ev.rejections}× rejected</Badge>
								{/if}
							</div>
							<Switch
								checked={Boolean(ev?.autoApply && ev.rejections === 0)}
								aria-label={`Auto-apply ${alias}`}
								onCheckedChange={(checked) =>
									void toggleAliasAutoApply(alias, checked)}
							/>
						</div>
					{/each}
				</div>
			{/if}
		{/if}
		<div class="flex justify-end gap-2">
			{#if entry}<Button variant="outline" onclick={onClose}>Cancel</Button
				>{/if}
			<Button type="submit" disabled={saving || !term.trim()}
				>{entry ? 'Save' : 'Add'}</Button
			>
		</div>
	</div>
	{#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
</form>
