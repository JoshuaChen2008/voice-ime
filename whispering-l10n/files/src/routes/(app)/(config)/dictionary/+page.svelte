<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import * as DropdownMenu from '@epicenter/ui/dropdown-menu';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { Spinner } from '@epicenter/ui/spinner';
	import { Switch } from '@epicenter/ui/switch';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Pin from '@lucide/svelte/icons/pin';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SearchIcon from '@lucide/svelte/icons/search';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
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
	const enabledCount = $derived(entries.filter((e) => e.enabled).length);
	const disabledCount = $derived(entries.length - enabledCount);
	const automaticCount = $derived(
		entries.filter((e) => isAutomaticSource(e.source)).length,
	);
	const autoApplyCount = $derived(entries.filter((e) => e.autoApply).length);
	const staleCount = $derived(entries.filter((e) => e.staleCandidate).length);
	const hasAutoApply = $derived(autoApplyCount > 0);
	const stale = $derived(staleCount > 0);
	const byTerm = $derived(new Map(entries.map((e) => [normalize(e.term), e])));

	let search = $state('');
	let filter = $state('All');
	let addOpen = $state(false);
	let editing = $state<HotwordEntry>();
	let settingsOpen = $state(false);
	let busy = $state(false);
	let notice = $state('');

	const filterTabs = $derived([
		{ key: 'All', count: entries.length },
		{ key: 'Enabled', count: enabledCount },
		{ key: 'Auto-added', count: automaticCount },
		...(hasAutoApply ? [{ key: 'Auto-apply', count: autoApplyCount }] : []),
		{ key: 'Disabled', count: disabledCount },
		...(stale ? [{ key: 'Stale', count: staleCount }] : []),
	]);

	$effect(() => {
		if ((!stale && filter === 'Stale') || (!hasAutoApply && filter === 'Auto-apply')) {
			filter = 'All';
		}
	});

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

<svelte:head><title>Dictionary - voice-ime</title></svelte:head>

{#snippet changedTerms(label: string, terms: string[])}
	{#if terms.length}
		<div class="flex flex-wrap items-center gap-2">
			<span class="font-medium text-foreground">{label}</span>
			{#each terms as term}
				{@const entry = byTerm.get(normalize(term))}
				{#if entry}
					<div class="flex items-center gap-1 rounded-lg border border-border bg-background px-2 py-0.5">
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
								class="h-6 px-1.5 text-xs"
								onclick={() => change(api.toggleEntry.execute(entry.id))}
								>Disable</Button
							>
						{:else}
							<span class="text-muted-foreground">Disabled</span>
						{/if}
						{#if isAutomaticSource(entry.source)}
							<Button
								size="icon-xs"
								variant="ghost"
								aria-label="Delete and block"
								title="Delete and block"
								onclick={() => remove(entry)}><Trash class="size-3" /></Button
							>
						{/if}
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

<main class="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-5 px-4 pb-10 pt-2 sm:px-6">
	<!-- Page Header: Scheme 3 clean action bar with elongated Add Term CTA on far right -->
	<header class="flex flex-wrap items-end justify-between gap-3">
		<div class="space-y-1">
			<div class="flex items-center gap-2">
				<h1 class="text-2xl font-bold tracking-tight text-foreground">
					Dictionary
				</h1>
				<OpenFolderButton
					getFolderPath={PATHS.DB.DICTIONARY}
					tooltipText="Open dictionary folder"
				/>
			</div>
			<p class="text-xs text-muted-foreground">
				Help transformations recognize names, technical terms and common
				mishearings.
			</p>
		</div>

		<div class="flex flex-wrap items-center gap-2">
			<Button
				variant="outline"
				size="sm"
				class="rounded-xl"
				onclick={() => lastDictation.openQuickCorrect()}
				title={lastDictation.current?.deliveredText ??
					'Manually teach a correction'}
			>
				Correct Last Dictation
			</Button>

			<DropdownMenu.Root>
				<DropdownMenu.Trigger>
					{#snippet child({ props })}
						<Button
							{...props}
							variant="outline"
							size="sm"
							disabled={busy || !store.data}
							class="gap-1.5 rounded-xl"
						>
							{#if busy}
								<Spinner class="size-3.5" />
							{:else}
								<SparklesIcon class="size-3.5" />
							{/if}
							<span>Extract &amp; Maintain</span>
							<ChevronDownIcon class="size-3.5 text-muted-foreground" />
						</Button>
					{/snippet}
				</DropdownMenu.Trigger>
				<DropdownMenu.Content align="end" class="w-48">
					<DropdownMenu.Item
						disabled={busy}
						onclick={() => run('incremental')}
					>
						Extract from History
					</DropdownMenu.Item>
					<DropdownMenu.Item disabled={busy} onclick={() => run('recent')}>
						Scan Recent 50
					</DropdownMenu.Item>
					<DropdownMenu.Separator />
					<DropdownMenu.Item
						disabled={busy || !entries.length}
						onclick={() => run('consolidate')}
					>
						Consolidate Dictionary
					</DropdownMenu.Item>
				</DropdownMenu.Content>
			</DropdownMenu.Root>

			<Button
				variant="outline"
				size="sm"
				class="gap-1.5 rounded-xl"
				disabled={!store.data}
				onclick={() => (settingsOpen = true)}
			>
				<SlidersHorizontalIcon class="size-3.5" />
				<span>Settings</span>
			</Button>

			<Button
				type="button"
				size="sm"
				disabled={!store.data}
				onclick={() => (addOpen = true)}
				class="min-w-[126px] rounded-xl px-4 font-semibold"
			>
				<PlusIcon class="size-4" />
				<span>Add term</span>
			</Button>
		</div>
	</header>

	{#if store.isError || extractorState.isError}
		<p role="alert" class="rounded-2xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
			Could not load the dictionary.
		</p>
	{:else if store.data}
		{#if busy}
			<div
				role="status"
				class="flex items-center gap-2 rounded-2xl border border-border bg-card px-4 py-2.5 text-xs text-muted-foreground"
			>
				<Spinner class="size-3.5" />
				<span>Updating dictionary…</span>
			</div>
		{/if}

		{#if summary}
			<section
				class={summary.error
					? 'space-y-2 rounded-2xl border border-destructive/25 bg-destructive/5 px-4 py-3 text-xs'
					: 'space-y-2 rounded-2xl border border-border bg-card px-4 py-3 text-xs'}
				aria-live="polite"
			>
				<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
					<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
						<strong class="text-foreground">
							{summary.type === 'extract'
								? 'Last extraction'
								: 'Last consolidation'}
						</strong>
						<time datetime={summary.ranAt} data-no-translate>
							{new Date(summary.ranAt).toLocaleString()}
						</time>
						<div>
							<span>Scanned</span>
							<span data-no-translate class="font-mono">{summary.scannedCount}</span>
						</div>
						{#if summary.type === 'consolidate'}
							<div>
								<span>Merged</span>
								<span data-no-translate class="font-mono">{summary.mergedCount}</span>
							</div>
							<div>
								<span>Flagged stale</span>
								<span data-no-translate class="font-mono">{summary.flaggedStaleCount}</span>
							</div>
						{/if}
					</div>
					{#if summary.error}
						<Link
							href="/settings/api-keys"
							class="shrink-0 font-medium underline underline-offset-4"
						>
							Open API Configuration →
						</Link>
					{/if}
				</div>
				{#if summary.error}
					<p class="font-medium text-destructive">{summary.error}</p>
				{/if}
				{@render changedTerms('Added', summary.addedTerms)}
				{@render changedTerms('Updated', summary.updatedTerms)}
			</section>
		{/if}

		<LearningActivityStrip
			events={learningEvents}
			onBlockEntry={blockById}
		/>

		{#if notice}
			<p class="text-xs text-muted-foreground" role="status">{notice}</p>
		{/if}

		<!-- Unified Term List Card: Search + Stats Merged into Filter Pills -->
		<section class="overflow-hidden rounded-2xl border border-border bg-card">
			<div class="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-[var(--voice-surface-low)]/75 px-4 py-3">
				<div class="relative min-w-48 flex-1 sm:max-w-xs">
					<SearchIcon
						class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
					/>
					<Input
						class="h-8 rounded-xl bg-card pl-8 text-xs"
						type="search"
						bind:value={search}
						aria-label="Search dictionary"
						placeholder="Search terms, aliases or notes"
					/>
				</div>

				<div class="flex flex-wrap items-center gap-1">
					{#each filterTabs as tab (tab.key)}
						{@const active = filter === tab.key}
						<button
							type="button"
							aria-pressed={active}
							onclick={() => (filter = tab.key)}
							class={active
								? 'inline-flex items-center gap-1.5 rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground shadow-2xs ring-1 ring-border/70 transition-colors'
								: 'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground'}
						>
							<span>{tab.key}</span>
							<span
								data-no-translate
								class="font-mono text-[10.5px] tabular-nums opacity-75"
							>
								{tab.count}
							</span>
						</button>
					{/each}
				</div>
			</div>

			<ul class="divide-y divide-border">
				{#each visible as entry (entry.id)}
					<li class="flex items-center gap-2.5 px-4 py-3 text-sm transition-colors hover:bg-[var(--voice-surface-low)]/45 sm:gap-3">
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
							class="size-7 rounded-lg"
						>
							<Pin
								class={entry.pinned
									? 'size-3.5 fill-current text-[var(--voice-accent-ink)]'
									: 'size-3.5 text-muted-foreground'}
							/>
						</Button>

						<div class="min-w-0 flex-1 space-y-1">
							<div class="flex flex-wrap items-center gap-1.5">
								<strong
									data-no-translate
									class="break-all text-[13.5px] font-semibold text-foreground"
								>
									{entry.term}
								</strong>
								<Badge variant="outline" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
									{categories[entry.category]}
								</Badge>
								{#if isHistoryAutoSource(entry.source)}
									<Badge variant="secondary" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
										<span>History</span>
										<span data-no-translate class="ml-0.5 font-mono">
											{Math.round(entry.confidence * 100)}%
										</span>
									</Badge>
								{:else if entry.source === 'user_edit'}
									<Badge variant="secondary" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
										<span>Edit-learned</span>
										<span data-no-translate class="ml-0.5 font-mono">
											({entry.userVotes ?? 1})
										</span>
									</Badge>
								{:else if entry.source === 'agent'}
									<Badge variant="secondary" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
										Agent
									</Badge>
								{:else}
									<Badge variant="secondary" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
										Manual entry
									</Badge>
								{/if}
								{#if entry.autoApply}
									<Badge class="h-5 rounded-full bg-[var(--voice-accent-soft)] px-2 text-[10.5px] font-semibold text-[var(--voice-accent-ink)] hover:bg-[var(--voice-accent-soft)]">
										Auto-apply
									</Badge>
								{/if}
								{#if (entry.rejections ?? 0) > 0}
									<Badge variant="outline" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
										<span>Rejected</span>
										<span data-no-translate class="ml-0.5 font-mono">
											{entry.rejections}×
										</span>
									</Badge>
								{/if}
								{#if entry.staleCandidate}
									<Badge variant="outline" class="h-5 rounded-full px-2 text-[10.5px] font-normal">
										Stale
									</Badge>
								{/if}
							</div>

							{#if entry.aliases.length}
								<div data-no-translate class="flex flex-wrap gap-1">
									{#each entry.aliases as alias}
										<Badge
											class="max-w-full whitespace-normal break-all rounded-md px-1.5 py-0 text-[11px] font-normal text-muted-foreground"
											variant="outline"
										>
											{alias}
										</Badge>
									{/each}
								</div>
							{/if}

							{#if entry.note}
								<p
									data-no-translate
									class="break-words text-xs text-muted-foreground"
								>
									{entry.note}
								</p>
							{/if}
						</div>

						{#if entry.autoApply}
							<Button
								size="sm"
								variant="ghost"
								class="h-7 rounded-lg px-2 text-xs text-muted-foreground"
								onclick={() =>
									change(
										api.disableEntryAutoApply.execute(entry.id),
										'Auto-apply disabled.',
									)}
							>
								Disable auto-apply
							</Button>
						{/if}

						<div class="shrink-0 text-xs tabular-nums text-muted-foreground">
							<span>Hits</span>
							<span data-no-translate class="font-mono">{entry.hitCount}</span>
						</div>

						<div class="flex shrink-0 items-center gap-0.5">
							<Button
								size="icon-sm"
								variant="ghost"
								title="Edit"
								aria-label="Edit"
								class="size-7 rounded-lg text-muted-foreground hover:text-foreground"
								onclick={() => (editing = entry)}
							>
								<Pencil class="size-3.5" />
							</Button>
							<Button
								size="icon-sm"
								variant="ghost"
								title="Delete"
								aria-label="Delete"
								class="size-7 rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
								onclick={() => remove(entry)}
							>
								<Trash class="size-3.5" />
							</Button>
						</div>
					</li>
				{:else}
					<li class="flex flex-col items-center justify-center gap-2.5 px-6 py-12 text-center">
						<p class="text-sm text-muted-foreground">
							{entries.length
								? 'No matching terms.'
								: 'Add your first term or extract from history.'}
						</p>
						{#if entries.length === 0}
							<Button
								type="button"
								size="sm"
								variant="outline"
								class="min-w-[126px] rounded-xl px-4 font-medium"
								onclick={() => (addOpen = true)}
							>
								<PlusIcon class="size-4" />
								<span>Add term</span>
							</Button>
						{/if}
					</li>
				{/each}
			</ul>
		</section>

		{#if settingsOpen}
			<DictionarySettings
				store={store.data}
				close={() => (settingsOpen = false)}
			/>
		{/if}

		<!-- Scheme 3: Add Term Modal -->
		{#if addOpen}
			<Dialog.Root
				open
				onOpenChange={(open) => {
					if (!open) addOpen = false;
				}}
			>
				<Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-lg">
					<Dialog.Header>
						<Dialog.Title>Add term</Dialog.Title>
						<Dialog.Description>
							Manual terms are protected during automatic extraction.
						</Dialog.Description>
					</Dialog.Header>
					<EntryForm onClose={() => (addOpen = false)} />
				</Dialog.Content>
			</Dialog.Root>
		{/if}

		<!-- Edit Term Modal -->
		{#if editing}
			<Dialog.Root
				open
				onOpenChange={(open) => {
					if (!open) editing = undefined;
				}}
			>
				<Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-lg">
					<Dialog.Header>
						<Dialog.Title>Edit term</Dialog.Title>
						<Dialog.Description>
							Your changes are protected during future extractions.
						</Dialog.Description>
					</Dialog.Header>
					<EntryForm entry={editing} onClose={() => (editing = undefined)} />
				</Dialog.Content>
			</Dialog.Root>
		{/if}
	{:else}
		<p role="status" class="text-sm text-muted-foreground">Loading</p>
	{/if}
</main>
