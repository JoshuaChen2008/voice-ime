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
	import * as Select from '@epicenter/ui/select';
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

	const categoryOptions = Object.entries(categories) as Array<
		[HotwordCategory, string]
	>;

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
		error = '';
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

<form class="space-y-4 text-sm" onsubmit={save}>
	<div class="grid gap-3.5">
		<label class="grid gap-1.5">
			<span class="text-xs font-medium text-foreground">Term</span>
			<Input
				required
				autofocus
				bind:value={term}
				oninput={() => (error = '')}
				placeholder="Correct spelling"
				class="rounded-xl"
			/>
		</label>

		<label class="grid gap-1.5">
			<span class="text-xs font-medium text-foreground">Aliases</span>
			<Input
				bind:value={aliases}
				placeholder="Separate with commas or 、"
				class="rounded-xl"
			/>
		</label>

		<div class="grid gap-3 sm:grid-cols-[150px_1fr]">
			<div class="grid gap-1.5">
				<span class="text-xs font-medium text-foreground">Category</span>
				<Select.Root
					type="single"
					value={category}
					onValueChange={(v) => {
						if (v && v in categories) {
							category = v as HotwordCategory;
						}
					}}
				>
					<Select.Trigger class="w-full rounded-xl">
						{categories[category]}
					</Select.Trigger>
					<Select.Content>
						{#each categoryOptions as [key, label] (key)}
							<Select.Item value={key} {label} />
						{/each}
					</Select.Content>
				</Select.Root>
			</div>

			<label class="grid gap-1.5">
				<span class="text-xs font-medium text-foreground">Note</span>
				<Input
					bind:value={note}
					placeholder="Optional context"
					class="rounded-xl"
				/>
			</label>
		</div>

		{#if entry}
			<div class="space-y-3 rounded-xl border border-border bg-[var(--voice-surface-low)]/60 p-3">
				<div class="flex flex-wrap items-center justify-between gap-3">
					<div class="flex flex-wrap items-center gap-5">
						<label class="flex items-center gap-2 text-xs font-medium">
							<Switch bind:checked={enabled} />
							<span>Enabled</span>
						</label>
						<label class="flex items-center gap-2 text-xs font-medium">
							<Switch bind:checked={pinned} />
							<span>Pinned</span>
						</label>
					</div>
					<div class="flex items-center gap-2 text-xs text-muted-foreground">
						<span>
							<span>Edit votes</span>:
							<span data-no-translate class="font-mono">{entry.userVotes ?? 0}</span>
						</span>
						<span data-no-translate>·</span>
						<span>
							<span>Rejections</span>:
							<span data-no-translate class="font-mono">{entry.rejections ?? 0}</span>
						</span>
					</div>
				</div>

				{#if entry.aliases.length > 0}
					<div class="space-y-2 border-t border-border/70 pt-2.5">
						<div class="text-xs font-medium text-foreground">
							Per-alias auto-apply rules
						</div>
						{#each entry.aliases as alias (alias)}
							{@const ev = aliasEvidenceFor(alias)}
							<div class="flex items-center justify-between gap-2 text-xs">
								<div class="flex flex-wrap items-center gap-1.5">
									<span data-no-translate class="font-medium">{alias}</span>
									<span class="text-muted-foreground" data-no-translate>→</span>
									<span data-no-translate>{entry.term}</span>
									{#if ev?.userVotes}
										<Badge variant="outline" class="text-[10.5px]">
											<span data-no-translate>{ev.userVotes}</span>
											<span class="ml-0.5">edits</span>
										</Badge>
									{/if}
									{#if ev?.rejections}
										<Badge variant="outline" class="text-[10.5px]">
											<span data-no-translate>{ev.rejections}×</span>
											<span class="ml-0.5">Rejected</span>
										</Badge>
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
			</div>
		{/if}
	</div>

	{#if error}
		<p class="text-xs font-medium text-destructive" role="alert">{error}</p>
	{/if}

	<div class="flex items-center justify-end gap-2 border-t border-border/70 pt-3">
		{#if onClose}
			<Button type="button" variant="outline" class="rounded-xl" onclick={onClose}>
				Cancel
			</Button>
		{/if}
		<Button
			type="submit"
			disabled={saving || !term.trim()}
			class="min-w-[116px] rounded-xl px-4 font-semibold"
		>
			{entry ? 'Save' : 'Add term'}
		</Button>
	</div>
</form>
