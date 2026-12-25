<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import { Input } from '@epicenter/ui/input';
	import { Switch } from '@epicenter/ui/switch';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Pin from '@lucide/svelte/icons/pin';
	import Trash from '@lucide/svelte/icons/trash-2';
	import { createQuery } from '@tanstack/svelte-query';
	import { confirmationDialog } from '$lib/components/ConfirmationDialog.svelte';
	import OpenFolderButton from '$lib/components/OpenFolderButton.svelte';
	import { PATHS } from '$lib/constants/paths';
	import { rpc } from '$lib/query';
	import {
		isAutomaticSource,
		isHistoryAutoSource,
		normalize,
		type HotwordEntry,
	} from '$lib/services/isomorphic/dictionary/schema';
	import { lastDictation } from '$lib/stores/last-dictation.svelte';
	import DictionarySettings from './DictionarySettings.svelte';
	import EntryForm, { categories } from './EntryForm.svelte';
	import LearningActivityStrip from './LearningActivityStrip.svelte';

	const api = rpc.dictionary;
	const store = createQuery(() => api.load.options);
	const extractorState = createQuery(() => api.loadExtractorState.options);
	const summary = $derived(extractorState.data?.lastRunSummary);
	const learningEvents = $derived(
		extractorState.data?.recentLearningEvents ?? [],
	);
	const entries = $derived(store.data?.entries ?? []);
	const enabled = $derived(entries.filter((e) => e.enabled).length);
	const automatic = $derived(
		entries.filter((e) => isAutomaticSource(e.source)).length,
	);
	const hasAutoApply = $derived(entries.some((e) => e.autoApply));
	const stale = $derived(entries.some((e) => e.staleCandidate));
	const byTerm = $derived(new Map(entries.map((e) => [normalize(e.term), e])));
	let search = $state('');
	let filter = $state('All');
	let editing = $state<HotwordEntry>();
	let settingsOpen = $state(false);
	let busy = $state(false);
	let notice = $state('');
	const visible = $derived(
		entries
			.filter((e) => {
				if (filter === 'Enabled' && !e.enabled) return false;
				if (filter === 'Disabled' && e.enabled) return false;
				if (filter === 'Auto-added' && !isAutomaticSource(e.source))
					return false;
				if (filter === 'Auto-apply' && !e.autoApply) return false;
				if (filter === 'Stale' && stale && !e.staleCandidate) return false;
				return [e.term, ...e.aliases, e.note].some((s) =>
					normalize(s).includes(normalize(search)),
				);
			})
			.sort(
				(a, b) =>
					Number(b.pinned) - Number(a.pinned) ||
					b.createdAt.localeCompare(a.createdAt),
			),
	);

	async function run(action: 'incremental' | 'recent' | 'consolidate') {
		busy = true;
		notice = '';
		const result =
			action === 'consolidate'
				? await api.consolidateDictionary.execute(undefined)
				: await api.extractFromHistory.execute({ mode: action });
		busy = false;
		if (result.error)
			void rpc.notify.error.execute({
				title: 'Dictionary task failed',
				description: result.error.message,
			});
	}

	async function change(job: Promise<{ error: unknown }>, success = '') {
		const result = await job;
		notice = result.error ? 'Could not update the dictionary.' : success;
		if (!stale && filter === 'Stale') filter = 'All';
		if (!hasAutoApply && filter === 'Auto-apply') filter = 'All';
		if (result.error)
			void rpc.notify.error.execute({
				title: 'Dictionary task failed',
				description: notice,
			});
		else if (success)
			void rpc.notify.success.execute({
				title: 'Dictionary',
				description: success,
			});
	}

	function remove(entry: HotwordEntry) {
		const block = isAutomaticSource(entry.source);
		confirmationDialog.open({
			title: 'Delete term?',
			description: block
				? 'This term will be blocked from future extractions. You can unblock it in dictionary settings.'
				: 'This removes the manual term from your dictionary.',
			confirm: {
				text: block ? 'Delete and block' : 'Delete',
				variant: 'destructive',
			},
			onConfirm: () =>
				change(
					api.deleteEntry.execute({ id: entry.id }),
					block ? 'Term deleted and blocked.' : 'Term deleted.',
				),
		});
	}

	function blockById(entryId: string) {
		const entry = entries.find((e) => e.id === entryId);
		if (entry) remove(entry);
	}
</script>

<svelte:head><title>Dictionary</title></svelte:head>

{#snippet changedTerms(label: string, terms: string[])}
	{#if terms.length}
		<div class="flex flex-wrap items-center gap-2">
			<span class="font-medium">{label}</span>
			{#each terms as term}
				{@const entry = byTerm.get(normalize(term))}
				{#if entry}
					<div class="flex items-center gap-1 rounded-md border px-2 py-1">
						<button
							data-no-translate
							class="max-w-48 truncate underline underline-offset-2"
							onclick={() => {
								search = term;
								filter = 'All';
							}}>{term}</button
						>
						{#if entry.enabled}
							<Button
								variant="ghost"
								size="sm"
								onclick={() => change(api.toggleEntry.execute(entry.id))}
								>Disable</Button
							>
						{:else}
							<span class="text-muted-foreground">Disabled</span>
						{/if}
						{#if isAutomaticSource(entry.source)}<Button
								size="icon-xs"
								variant="ghost"
								aria-label="Delete and block"
								title="Delete and block"
								onclick={() => remove(entry)}><Trash /></Button
							>{/if}
					</div>
				{:else}
					<span data-no-translate class="text-muted-foreground line-through"
						>{term}</span
					>
				{/if}
			{/each}
		</div>
	{/if}
{/snippet}

<div class="mx-auto max-w-6xl space-y-5 p-4 sm:p-8">
	<header class="space-y-2">
		<div class="flex items-center gap-3">
			<h1 class="text-2xl font-semibold tracking-tight">Dictionary</h1>
			<OpenFolderButton
				getFolderPath={PATHS.DB.DICTIONARY}
				tooltipText="Open dictionary folder"
			/>
			<Button
				class="ml-auto"
				variant="outline"
				disabled={!store.data}
				onclick={() => (settingsOpen = true)}>Settings</Button
			>
		</div>
		<p class="text-muted-foreground text-sm">
			Help transformations recognize names, technical terms and common
			mishearings.
		</p>
		<div class="flex flex-wrap gap-2">
			<Badge variant="secondary"><span>Total</span> {entries.length}</Badge>
			<Badge variant="secondary"><span>Enabled</span> {enabled}</Badge>
			<Badge variant="secondary"><span>Auto-added</span> {automatic}</Badge>
			<Badge variant="secondary"
				><span>Disabled</span> {entries.length - enabled}</Badge
			>
		</div>
	</header>
	{#if store.isError || extractorState.isError}
		<p role="alert" class="text-destructive">Could not load the dictionary.</p>
	{:else if store.data}
		<div class="flex flex-wrap items-center gap-2">
			<Button
				variant="secondary"
				disabled={busy}
				onclick={() => run('incremental')}>Extract from History</Button
			>
			<Button variant="outline" disabled={busy} onclick={() => run('recent')}
				>Scan Recent 50</Button
			>
			<Button
				variant="outline"
				disabled={busy || !entries.length}
				onclick={() => run('consolidate')}>Consolidate Dictionary</Button
			>
			<Button
				variant="outline"
				onclick={() => lastDictation.openQuickCorrect()}
				title={lastDictation.current?.deliveredText ??
					'Manually teach a correction'}
			>
				Correct Last Dictation
			</Button>
			{#if busy}<span role="status" class="text-muted-foreground text-sm"
					>Updating dictionary…</span
				>{/if}
		</div>
		{#if summary}
			<section
				class="bg-muted/40 space-y-2 rounded-lg border p-3 text-sm"
				aria-live="polite"
			>
				<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
					<strong
						>{summary.type === 'extract'
							? 'Last extraction'
							: 'Last consolidation'}</strong
					>
					<time datetime={summary.ranAt}
						>{new Date(summary.ranAt).toLocaleString()}</time
					>
					<div><span>Scanned</span> {summary.scannedCount}</div>
					{#if summary.type === 'consolidate'}
						<div><span>Merged</span> {summary.mergedCount}</div>
						<div><span>Flagged stale</span> {summary.flaggedStaleCount}</div>
					{/if}
				</div>
				{#if summary.error}<p class="text-destructive">{summary.error}</p>{/if}
				{@render changedTerms('Added', summary.addedTerms)}
				{@render changedTerms('Updated', summary.updatedTerms)}
			</section>
		{/if}
		<LearningActivityStrip
			events={learningEvents}
			onBlockEntry={blockById}
		/>
		<EntryForm />
		{#if notice}<p class="text-sm" role="status">{notice}</p>{/if}
		<div class="flex flex-wrap items-center gap-3 border-t pt-5">
			<Input
				class="min-w-44 flex-1"
				type="search"
				bind:value={search}
				aria-label="Search dictionary"
				placeholder="Search terms, aliases or notes"
			/>
			<div class="flex flex-wrap gap-1">
				{#each ['All', 'Enabled', 'Auto-added', ...(hasAutoApply ? ['Auto-apply'] : []), 'Disabled', ...(stale ? ['Stale'] : [])] as name}
					<Button
						class="rounded-full"
						size="sm"
						variant={filter === name ? 'secondary' : 'ghost'}
						aria-pressed={filter === name}
						onclick={() => (filter = name)}>{name}</Button
					>
				{/each}
			</div>
		</div>
		<ul class="divide-y rounded-lg border">
			{#each visible as entry (entry.id)}
				<li class="flex items-center gap-2 px-3 py-3 text-sm sm:gap-3">
					<Switch
						checked={entry.enabled}
						aria-label={entry.enabled ? 'Disable term' : 'Enable term'}
						onCheckedChange={() => change(api.toggleEntry.execute(entry.id))}
					/>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-pressed={entry.pinned}
						title={entry.pinned ? 'Unpin term' : 'Pin term'}
						aria-label={entry.pinned ? 'Unpin term' : 'Pin term'}
						onclick={() => change(api.togglePin.execute(entry.id))}
						><Pin
							class={entry.pinned ? 'fill-current' : 'text-muted-foreground'}
						/></Button
					>
					<div class="min-w-0 flex-1 space-y-1">
						<div class="flex flex-wrap items-center gap-1.5">
							<strong data-no-translate class="break-all">{entry.term}</strong>
							<Badge variant="outline">{categories[entry.category]}</Badge>
							{#if isHistoryAutoSource(entry.source)}
								<Badge variant="secondary"
									><span>History</span>
									{Math.round(entry.confidence * 100)}%</Badge
								>
							{:else if entry.source === 'user_edit'}
								<Badge variant="secondary"
									><span>Edit-learned</span>
									({entry.userVotes ?? 1})</Badge
								>
							{:else if entry.source === 'agent'}
								<Badge variant="secondary">Agent</Badge>
							{:else}
								<Badge variant="secondary">Manual entry</Badge>
							{/if}
							{#if entry.autoApply}
								<Badge variant="default">Auto-apply</Badge>
							{/if}
							{#if (entry.rejections ?? 0) > 0}
								<Badge variant="outline"
									><span>Rejected</span> {entry.rejections}×</Badge
								>
							{/if}
							{#if entry.staleCandidate}<Badge variant="outline">Stale</Badge
								>{/if}
						</div>
						{#if entry.aliases.length}
							<div data-no-translate class="flex flex-wrap gap-1">
								{#each entry.aliases as alias}<Badge
										class="max-w-full whitespace-normal break-all"
										variant="outline">{alias}</Badge
									>{/each}
							</div>
						{/if}
						{#if entry.note}<p
								data-no-translate
								class="text-muted-foreground break-words"
							>
								{entry.note}
							</p>{/if}
					</div>
					{#if entry.autoApply}
						<Button
							size="sm"
							variant="ghost"
							onclick={() =>
								change(
									api.disableEntryAutoApply.execute(entry.id),
									'Auto-apply disabled.',
								)}
						>
							Disable auto-apply
						</Button>
					{/if}
					<div class="text-muted-foreground text-xs tabular-nums">
						<span>Hits</span>
						{entry.hitCount}
					</div>
					<Button
						size="icon-sm"
						variant="ghost"
						title="Edit"
						aria-label="Edit"
						onclick={() => (editing = entry)}><Pencil /></Button
					>
					<Button
						size="icon-sm"
						variant="ghost"
						title="Delete"
						aria-label="Delete"
						onclick={() => remove(entry)}><Trash /></Button
					>
				</li>
			{:else}
				<li class="text-muted-foreground p-8 text-center text-sm">
					{entries.length
						? 'No matching terms.'
						: 'Add your first term or extract from history.'}
				</li>
			{/each}
		</ul>
		{#if settingsOpen}<DictionarySettings
				store={store.data}
				close={() => (settingsOpen = false)}
			/>{/if}
		{#if editing}
			<Dialog.Root
				open
				onOpenChange={(open) => {
					if (!open) editing = undefined;
				}}
			>
				<Dialog.Content class="max-h-[85vh] overflow-y-auto">
					<Dialog.Header>
						<Dialog.Title>Edit term</Dialog.Title>
						<Dialog.Description
							>Your changes are protected during future extractions.</Dialog.Description
						>
					</Dialog.Header>
					<EntryForm entry={editing} onClose={() => (editing = undefined)} />
				</Dialog.Content>
			</Dialog.Root>
		{/if}
	{:else}
		<p role="status">Loading</p>
	{/if}
</div>
