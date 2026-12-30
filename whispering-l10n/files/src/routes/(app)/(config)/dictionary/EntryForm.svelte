<script module lang="ts">
	import {
		isAutomaticSource,
		isHistoryAutoSource,
		type HotwordCategory,
		type HotwordEntry,
		type HotwordSource,
	} from '$lib/services/isomorphic/dictionary/schema';
	export const categories: Record<HotwordCategory, string> = {
		general: 'General',
		tech: 'Technical',
		person: 'Person',
		product: 'Product',
		correction: 'Correction',
	};

	export type SourceClassification = {
		bucket: 'manual' | 'history' | 'learned';
		label: 'Manual entry' | 'History' | 'Edit-learned' | 'Agent';
	};

	export function classifyEntrySource(
		source: HotwordSource,
	): SourceClassification {
		if (!isAutomaticSource(source)) {
			return { bucket: 'manual', label: 'Manual entry' };
		}
		if (isHistoryAutoSource(source)) {
			return { bucket: 'history', label: 'History' };
		}
		if (source === 'user_edit') {
			return { bucket: 'learned', label: 'Edit-learned' };
		}
		return { bucket: 'learned', label: 'Agent' };
	}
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
	let mutatingAutoApply = $state(false);
	let aliasSwitchReset = $state(0);
	let error = $state('');

	const sourceInfo = $derived(
		entry ? classifyEntrySource(entry.source) : null,
	);

	const categoryOptions = Object.entries(categories) as Array<
		[HotwordCategory, string]
	>;

	function aliasEvidenceFor(alias: string) {
		return entry?.aliasEvidence?.find(
			(ev) => normalize(ev.alias) === normalize(alias),
		);
	}

	async function toggleAliasAutoApply(alias: string, checked: boolean) {
		if (!entry || saving || mutatingAutoApply) return;
		error = '';
		mutatingAutoApply = true;
		const res = await rpc.dictionary.setAliasAutoApply.execute({
			entryId: entry.id,
			alias,
			autoApply: checked,
		});
		mutatingAutoApply = false;
		if (res.error) {
			error = 'Could not save this term.';
			aliasSwitchReset += 1;
			void rpc.notify.error.execute({
				title: 'Dictionary task failed',
				description: error,
			});
			return;
		}
		if (checked) {
			enabled = true;
		}
	}

	async function disableAllAutoApply() {
		if (!entry || saving || mutatingAutoApply) return;
		error = '';
		mutatingAutoApply = true;
		const res = await rpc.dictionary.disableEntryAutoApply.execute(entry.id);
		mutatingAutoApply = false;
		if (res.error) {
			error = 'Could not save this term.';
			void rpc.notify.error.execute({
				title: 'Dictionary task failed',
				description: error,
			});
			return;
		}
		void rpc.notify.success.execute({
			title: 'Dictionary',
			description: 'Auto-apply disabled.',
		});
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		if (saving || mutatingAutoApply || !term.trim()) return;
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
				<div class="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2.5 text-xs text-muted-foreground">
					<div class="flex flex-wrap items-center gap-1.5">
						<span>Source</span>
						{#if sourceInfo}
							<span class="font-medium text-foreground">
								<span>{sourceInfo.label}</span>
								{#if sourceInfo.bucket === 'history'}
									<span data-no-translate class="ml-0.5 font-mono">
										{Math.round(entry.confidence * 100)}%
									</span>
								{/if}
							</span>
						{/if}
						<span data-no-translate>·</span>
						<span>
							<span>Hits</span>
							<span data-no-translate class="ml-0.5 font-mono text-foreground">{entry.hitCount}</span>
						</span>
						{#if entry.staleCandidate}
							<Badge variant="outline" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
								Stale
							</Badge>
						{/if}
					</div>
					{#if entry.autoApply}
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={saving || mutatingAutoApply}
							class="h-6 rounded-md px-2 text-xs text-[var(--voice-accent-ink)] hover:bg-[var(--voice-accent-soft)]"
							onclick={() => void disableAllAutoApply()}
						>
							Disable auto-apply
						</Button>
					{/if}
				</div>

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
								{#key `${alias}:${aliasSwitchReset}`}
									<Switch
										disabled={saving || mutatingAutoApply}
										checked={Boolean(ev?.autoApply && ev.rejections === 0)}
										aria-label={`Auto-apply ${alias}`}
										onCheckedChange={(checked) =>
											void toggleAliasAutoApply(alias, checked)}
									/>
								{/key}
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
			disabled={saving || mutatingAutoApply || !term.trim()}
			class="min-w-[116px] rounded-xl px-4 font-semibold"
		>
			{entry ? 'Save' : 'Add term'}
		</Button>
	</div>
</form>
