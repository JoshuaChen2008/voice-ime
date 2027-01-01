<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import * as DropdownMenu from '@epicenter/ui/dropdown-menu';
	import { Link } from '@epicenter/ui/link';
	import { Spinner } from '@epicenter/ui/spinner';
	import { cn } from '@epicenter/ui/utils';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import ChevronUpIcon from '@lucide/svelte/icons/chevron-up';
	import PauseIcon from '@lucide/svelte/icons/pause';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PinIcon from '@lucide/svelte/icons/pin';
	import PlayIcon from '@lucide/svelte/icons/play';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SearchIcon from '@lucide/svelte/icons/search';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import XIcon from '@lucide/svelte/icons/x';
	import { createQuery } from '@tanstack/svelte-query';
	import { tick } from 'svelte';
	import { confirmationDialog } from '$lib/components/ConfirmationDialog.svelte';
	import OpenFolderButton from '$lib/components/OpenFolderButton.svelte';
	import { PATHS } from '$lib/constants/paths';
	import { rpc } from '$lib/query';
	import {
		isAutomaticSource,
		normalize,
		type HotwordEntry,
	} from '$lib/services/isomorphic/dictionary/schema';
	import { lastDictation } from '$lib/stores/last-dictation.svelte';
	import DictionarySettings from './DictionarySettings.svelte';
	import EntryForm, { classifyEntrySource } from './EntryForm.svelte';
	import LearningActivityStrip from './LearningActivityStrip.svelte';

	type DictionaryFilter =
		| 'All'
		| 'Manual'
		| 'Auto-added'
		| 'Auto-apply'
		| 'Disabled'
		| 'Stale';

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
	const manualCount = $derived(entries.length - automaticCount);
	const autoApplyCount = $derived(entries.filter((e) => e.autoApply).length);
	const staleCount = $derived(entries.filter((e) => e.staleCandidate).length);
	const hasAutoApply = $derived(autoApplyCount > 0);
	const stale = $derived(staleCount > 0);
	const byTerm = $derived(new Map(entries.map((e) => [normalize(e.term), e])));
	const entryIds = $derived(new Set(entries.map((e) => e.id)));

	let search = $state('');
	let searchOpen = $state(false);
	let searchInputEl = $state<HTMLInputElement | null>(null);
	let searchTriggerEl = $state<HTMLButtonElement | null>(null);
	let filter = $state<DictionaryFilter>('All');
	let summaryExpanded = $state(false);
	let lastSummaryRanAt = $state<string | null>(null);
	let addOpen = $state(false);
	let editingId = $state<string | null>(null);
	let settingsOpen = $state(false);
	let busy = $state(false);
	let notice = $state('');

	const editing = $derived(
		editingId ? entries.find((e) => e.id === editingId) : undefined,
	);

	const hasSummaryChanges = $derived(
		Boolean(
			summary &&
				(summary.addedTerms.length > 0 || summary.updatedTerms.length > 0),
		),
	);

	const isSearchExpanded = $derived(searchOpen || search.trim().length > 0);

	const filterTabs = $derived<
		Array<{ key: DictionaryFilter; label: string; count: number }>
	>([
		{ key: 'All', label: 'All', count: entries.length },
		{ key: 'Manual', label: 'Manual entry', count: manualCount },
		{ key: 'Auto-added', label: 'Auto-added', count: automaticCount },
		...(hasAutoApply
			? [{ key: 'Auto-apply' as const, label: 'Auto-apply', count: autoApplyCount }]
			: []),
		...(disabledCount > 0
			? [{ key: 'Disabled' as const, label: 'Disabled', count: disabledCount }]
			: []),
		...(stale
			? [{ key: 'Stale' as const, label: 'Stale', count: staleCount }]
			: []),
	]);

	$effect(() => {
		if (
			(!stale && filter === 'Stale') ||
			(!hasAutoApply && filter === 'Auto-apply') ||
			(disabledCount === 0 && filter === 'Disabled')
		) {
			filter = 'All';
		}
	});

	$effect(() => {
		if (editingId && !editing) {
			editingId = null;
		}
	});

	$effect(() => {
		const ranAt = summary?.ranAt ?? null;
		if (ranAt !== lastSummaryRanAt) {
			lastSummaryRanAt = ranAt;
			summaryExpanded = false;
		} else if (!hasSummaryChanges && summaryExpanded) {
			summaryExpanded = false;
		}
	});

	const visible = $derived(
		entries
			.filter((e) => {
				if (filter === 'Manual' && isAutomaticSource(e.source)) return false;
				if (filter === 'Auto-added' && !isAutomaticSource(e.source))
					return false;
				if (filter === 'Disabled' && e.enabled) return false;
				if (filter === 'Auto-apply' && !e.autoApply) return false;
				if (filter === 'Stale' && stale && !e.staleCandidate) return false;
				const q = normalize(search);
				if (!q) return true;
				return [e.term, ...e.aliases, e.note].some((s) =>
					normalize(s).includes(q),
				);
			})
			.sort(
				(a, b) =>
					Number(b.enabled) - Number(a.enabled) ||
					Number(b.pinned) - Number(a.pinned) ||
					b.createdAt.localeCompare(a.createdAt),
			),
	);

	async function openSearch() {
		searchOpen = true;
		await tick();
		searchInputEl?.focus();
	}

	async function closeSearchAndRestoreFocus() {
		search = '';
		searchOpen = false;
		await tick();
		searchTriggerEl?.focus();
	}

	function clearSearchKeepFocus() {
		search = '';
		searchOpen = true;
		searchInputEl?.focus();
	}

	function sourceRailClass(entry: HotwordEntry): string {
		if (!entry.enabled) return 'bg-muted-foreground/35';
		const { bucket } = classifyEntrySource(entry.source);
		if (bucket === 'manual') return 'bg-foreground/75';
		if (bucket === 'history') return 'bg-[var(--voice-dict-auto)]';
		return 'bg-[var(--voice-dict-learned)]';
	}

	function tileSurfaceClass(entry: HotwordEntry): string {
		if (!entry.enabled) {
			return 'border-dashed border-border bg-transparent text-muted-foreground hover:border-foreground/20';
		}
		if (classifyEntrySource(entry.source).bucket === 'manual') {
			return 'border-border bg-[var(--voice-card-bright)] text-foreground hover:border-foreground/20';
		}
		return 'border-border bg-[var(--voice-dict-auto-bg)] text-foreground hover:border-foreground/20 hover:bg-card';
	}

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

	function editById(entryId: string) {
		if (entryIds.has(entryId)) editingId = entryId;
	}
</script>

<svelte:head><title>Dictionary - voice-ime</title></svelte:head>

{#snippet changedTerms(label: string, terms: string[])}
	{#if terms.length}
		<div class="flex flex-wrap items-center gap-1.5">
			<span class="font-medium text-foreground">{label}</span>
			{#each terms as term}
				{@const entry = byTerm.get(normalize(term))}
				{#if entry}
					<div class="flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5">
						<button
							type="button"
							data-no-translate
							class="max-w-44 truncate underline underline-offset-2"
							onclick={() => {
								search = term;
								searchOpen = true;
								filter = 'All';
								summaryExpanded = false;
							}}
						>
							{term}
						</button>
						<Button
							type="button"
							size="icon-xs"
							variant="ghost"
							aria-label="Edit term"
							title="Edit term"
							onclick={() => (editingId = entry.id)}
						>
							<PencilIcon class="size-3" />
						</Button>
						{#if entry.enabled}
							<Button
								type="button"
								variant="ghost"
								size="sm"
								class="h-5 px-1.5 text-[11px]"
								onclick={() => change(api.toggleEntry.execute(entry.id))}
							>
								Disable
							</Button>
						{:else}
							<span class="text-[11px] text-muted-foreground">Disabled</span>
						{/if}
						{#if isAutomaticSource(entry.source)}
							<Button
								type="button"
								size="icon-xs"
								variant="ghost"
								aria-label="Delete and block"
								title="Delete and block"
								onclick={() => remove(entry)}
							>
								<TrashIcon class="size-3" />
							</Button>
						{/if}
					</div>
				{:else}
					<span data-no-translate class="text-muted-foreground line-through">
						{term}
					</span>
				{/if}
			{/each}
		</div>
	{/if}
{/snippet}

<main class="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4 px-4 pb-10 pt-2 sm:px-6">
	<!-- Page Header -->
	<header class="flex flex-wrap items-end justify-between gap-3">
		<div class="space-y-0.5">
			<div class="flex items-center gap-2">
				<h1 class="text-2xl font-bold tracking-tight text-foreground">
					Dictionary
				</h1>
				<OpenFolderButton
					getFolderPath={PATHS.DB.DICTIONARY}
					tooltipText="Open dictionary folder"
				/>
				{#if store.data}
					<span
						data-no-translate
						class="ml-1 font-mono text-xs tabular-nums text-muted-foreground"
					>
						{enabledCount}/{entries.length}
					</span>
				{/if}
			</div>
			<p class="text-xs text-muted-foreground">
				Click a term to edit; hover to edit, disable, pin or delete.
			</p>
		</div>

		<div class="flex flex-wrap items-center gap-2">
			<Button
				type="button"
				variant="outline"
				size="sm"
				class="h-8 rounded-lg text-xs"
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
							type="button"
							variant="outline"
							size="sm"
							disabled={busy || !store.data}
							class="h-8 gap-1.5 rounded-lg text-xs"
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
				type="button"
				variant="outline"
				size="icon-sm"
				class="size-8 rounded-lg text-muted-foreground hover:text-foreground"
				disabled={!store.data}
				title="Dictionary settings"
				aria-label="Dictionary settings"
				onclick={() => (settingsOpen = true)}
			>
				<SlidersHorizontalIcon class="size-3.5" />
			</Button>

			<Button
				type="button"
				size="sm"
				disabled={!store.data}
				onclick={() => (addOpen = true)}
				class="h-8 min-w-[116px] rounded-lg px-3.5 text-xs font-semibold"
			>
				<PlusIcon class="size-3.5" />
				<span>Add term</span>
			</Button>
		</div>
	</header>

	{#if store.isError || extractorState.isError}
		<p
			role="alert"
			class="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
		>
			Could not load the dictionary.
		</p>
	{:else if store.data}
		{#if busy}
			<div
				role="status"
				class="flex items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2 text-xs text-muted-foreground"
			>
				<Spinner class="size-3.5" />
				<span>Updating dictionary…</span>
			</div>
		{/if}

		<!-- Slim Collapsible Last Extraction / Consolidation Strip -->
		{#if summary}
			<section
				class={summary.error
					? 'overflow-hidden rounded-xl border border-destructive/25 bg-destructive/5 text-xs'
					: 'overflow-hidden rounded-xl border border-border bg-card text-xs'}
				aria-live="polite"
			>
				<div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
					<div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-muted-foreground">
						<strong class="font-semibold text-foreground">
							{summary.type === 'extract'
								? 'Last extraction'
								: 'Last consolidation'}
						</strong>
						<time datetime={summary.ranAt} data-no-translate class="font-mono text-[11px]">
							{new Date(summary.ranAt).toLocaleString()}
						</time>
						<span data-no-translate class="opacity-40">·</span>
						<span>
							<span>Scanned</span>
							<span data-no-translate class="ml-0.5 font-mono text-foreground">{summary.scannedCount}</span>
						</span>
						{#if summary.type === 'extract'}
							{#if summary.addedTerms.length > 0}
								<span data-no-translate class="opacity-40">·</span>
								<span>
									<span>Added</span>
									<span data-no-translate class="ml-0.5 font-mono font-semibold text-foreground">{summary.addedTerms.length}</span>
								</span>
							{/if}
							{#if summary.updatedTerms.length > 0}
								<span data-no-translate class="opacity-40">·</span>
								<span>
									<span>Updated</span>
									<span data-no-translate class="ml-0.5 font-mono font-semibold text-foreground">{summary.updatedTerms.length}</span>
								</span>
							{/if}
						{:else}
							<span data-no-translate class="opacity-40">·</span>
							<span>
								<span>Merged</span>
								<span data-no-translate class="ml-0.5 font-mono text-foreground">{summary.mergedCount}</span>
							</span>
							<span data-no-translate class="opacity-40">·</span>
							<span>
								<span>Flagged stale</span>
								<span data-no-translate class="ml-0.5 font-mono text-foreground">{summary.flaggedStaleCount}</span>
							</span>
						{/if}
					</div>

					<div class="flex items-center gap-2">
						{#if summary.error}
							<Link
								href="/settings/api-keys"
								class="shrink-0 font-medium underline underline-offset-4"
							>
								Open API Configuration →
							</Link>
						{/if}
						{#if hasSummaryChanges}
							<button
								type="button"
								aria-expanded={summaryExpanded}
								onclick={() => (summaryExpanded = !summaryExpanded)}
								class="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-semibold text-foreground transition-colors hover:bg-accent/70"
							>
								<span>{summaryExpanded ? 'Collapse' : 'Review changes'}</span>
								{#if summaryExpanded}
									<ChevronUpIcon class="size-3.5 text-muted-foreground" />
								{:else}
									<ChevronDownIcon class="size-3.5 text-muted-foreground" />
								{/if}
							</button>
						{/if}
					</div>
				</div>

				{#if summary.error}
					<p class="border-t border-destructive/20 px-3.5 py-2 font-medium text-destructive">
						{summary.error}
					</p>
				{/if}

				{#if summaryExpanded && hasSummaryChanges}
					<div class="space-y-2 border-t border-border bg-[var(--voice-surface-low)]/75 px-3.5 py-2.5">
						{@render changedTerms('Added', summary.addedTerms)}
						{@render changedTerms('Updated', summary.updatedTerms)}
					</div>
				{/if}
			</section>
		{/if}

		<LearningActivityStrip
			events={learningEvents}
			editableEntryIds={entryIds}
			onEditEntry={editById}
			onBlockEntry={blockById}
		/>

		{#if notice}
			<p class="text-xs text-muted-foreground" role="status">{notice}</p>
		{/if}

		<!-- Architectural Underline Filter Tabs + Source Legend + Expandable Search -->
		<div class="flex flex-wrap items-center justify-between gap-3 border-b border-border">
			<div class="flex flex-wrap items-center gap-5">
				{#each filterTabs as tab (tab.key)}
					{@const active = filter === tab.key}
					<button
						type="button"
						aria-pressed={active}
						onclick={() => (filter = tab.key)}
						class={cn(
							'relative inline-flex items-center gap-1.5 pb-2.5 pt-1 text-[13px] transition-colors',
							active
								? 'font-semibold text-foreground'
								: 'font-medium text-muted-foreground hover:text-foreground',
						)}
					>
						<span>{tab.label}</span>
						<span
							data-no-translate
							class="font-mono text-[11px] tabular-nums opacity-70"
						>
							{tab.count}
						</span>
						{#if active}
							<span
								aria-hidden="true"
								class="absolute inset-x-0 -bottom-px h-0.5 rounded-t-full bg-primary"
							></span>
						{/if}
					</button>
				{/each}
			</div>

			<div class="flex items-center gap-3 pb-1.5">
				<!-- Quiet Scheme B Rail Legend -->
				<div
					class="hidden items-center gap-3 text-[11px] text-muted-foreground lg:flex"
					aria-hidden="true"
				>
					<span class="inline-flex items-center gap-1.5">
						<span class="h-3 w-[2.5px] rounded-full bg-foreground/75"></span>
						<span>Manual entry</span>
					</span>
					<span class="inline-flex items-center gap-1.5">
						<span class="h-3 w-[2.5px] rounded-full bg-[var(--voice-dict-auto)]"></span>
						<span>History</span>
					</span>
					<span class="inline-flex items-center gap-1.5">
						<span class="h-3 w-[2.5px] rounded-full bg-[var(--voice-dict-learned)]"></span>
						<span>Edit-learned / Agent</span>
					</span>
				</div>

				<!-- Expandable Search Magnifier -->
				<div
					class={cn(
						'flex h-7 items-center overflow-hidden rounded-lg border transition-[width,background-color,border-color,padding] duration-200 ease-out focus-within:border-foreground/25 focus-within:ring-2 focus-within:ring-ring',
						isSearchExpanded
							? 'w-52 border-border bg-card px-2'
							: 'w-7 border-transparent bg-transparent hover:border-border/80 hover:bg-card',
					)}
				>
					{#if isSearchExpanded}
						<span
							aria-hidden="true"
							onmousedown={(e) => {
								e.preventDefault();
								searchInputEl?.focus();
							}}
							class="inline-flex shrink-0 cursor-text items-center text-muted-foreground"
						>
							<SearchIcon class="size-3.5" />
						</span>
						<input
							bind:this={searchInputEl}
							bind:value={search}
							type="search"
							aria-label="Search dictionary"
							placeholder="Search terms, aliases or notes"
							onblur={() => {
								if (!search.trim()) {
									search = '';
									searchOpen = false;
								}
							}}
							onkeydown={(e) => {
								if (e.key === 'Escape') {
									e.preventDefault();
									void closeSearchAndRestoreFocus();
								}
							}}
							class="ml-1.5 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
						/>
						{#if search.trim()}
							<button
								type="button"
								aria-label="Clear search"
								title="Clear search"
								onmousedown={(e) => e.preventDefault()}
								onclick={clearSearchKeepFocus}
								class="ml-1 inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
							>
								<XIcon class="size-3" />
							</button>
						{/if}
					{:else}
						<button
							bind:this={searchTriggerEl}
							type="button"
							aria-label="Search dictionary"
							title="Search dictionary"
							onclick={() => void openSearch()}
							class="inline-flex size-7 items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none"
						>
							<SearchIcon class="size-3.5" />
						</button>
					{/if}
				</div>
			</div>
		</div>

		<!-- Scheme B: High-Density Icon-Free 3-Column Grid with 2.5px Left Source Rail -->
		{#if visible.length > 0}
			<ul class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
				{#each visible as entry (entry.id)}
					{@const isManual = !isAutomaticSource(entry.source)}
					<li
						class={cn(
							'group/tile relative overflow-hidden rounded-[9px] border transition-colors',
							tileSurfaceClass(entry),
						)}
					>
						<!-- 2.5px Left Source Accent Rail -->
						<span
							aria-hidden="true"
							class={cn(
								'pointer-events-none absolute inset-y-[9px] left-0 w-[2.5px] rounded-r-[2px]',
								sourceRailClass(entry),
							)}
						></span>

						<!-- Primary Interactive Surface: click to open Edit Modal -->
						<button
							type="button"
							title="Edit term"
							onclick={() => (editingId = entry.id)}
							class="flex h-[43px] w-full cursor-pointer items-center justify-between gap-2 pl-3.5 pr-3 text-left transition-[padding] duration-100 group-hover/tile:pr-[120px] group-focus-within/tile:pr-[120px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
						>
							<span
								data-no-translate
								class={cn(
									'min-w-0 truncate text-[13px]',
									!entry.enabled
										? 'font-normal text-muted-foreground/75 line-through'
										: isManual
											? 'font-semibold'
											: 'font-medium',
								)}
							>
								{entry.term}
							</span>

							{#if entry.aliases.length > 0}
								<span
									data-no-translate
									class={cn(
										'max-w-[44%] shrink-0 truncate text-[11px] group-hover/tile:hidden group-focus-within/tile:hidden',
										entry.autoApply && entry.enabled
											? 'text-[var(--voice-accent-ink)]'
											: 'text-muted-foreground',
									)}
								>
									{entry.aliases[0]}
								</span>
							{/if}
						</button>

						<!-- Subtle Top-Right Pin Indicator (matches B1 LED cue) -->
						{#if entry.pinned && entry.enabled}
							<span
								aria-hidden="true"
								class="pointer-events-none absolute top-1.5 right-1.5 size-[5px] rounded-full bg-primary transition-opacity duration-100 group-hover/tile:opacity-0 group-focus-within/tile:opacity-0"
							></span>
						{/if}

						<!-- Hover / Focus-Within Quick Actions (non-nested sibling controls) -->
						<div
							class="pointer-events-none absolute inset-y-0 right-1.5 flex items-center gap-1 opacity-0 transition-opacity duration-100 group-hover/tile:pointer-events-auto group-hover/tile:opacity-100 group-focus-within/tile:pointer-events-auto group-focus-within/tile:opacity-100"
						>
							<button
								type="button"
								title="Edit term"
								aria-label="Edit term"
								onclick={() => (editingId = entry.id)}
								class="inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-[var(--voice-card-bright)] text-muted-foreground shadow-2xs transition-colors hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								<PencilIcon class="size-3" />
							</button>

							<button
								type="button"
								title={entry.enabled ? 'Disable term' : 'Enable term'}
								aria-label={entry.enabled ? 'Disable term' : 'Enable term'}
								onclick={() => change(api.toggleEntry.execute(entry.id))}
								class="inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-[var(--voice-card-bright)] text-muted-foreground shadow-2xs transition-colors hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								{#if entry.enabled}
									<PauseIcon class="size-3" />
								{:else}
									<PlayIcon class="size-3" />
								{/if}
							</button>

							<button
								type="button"
								aria-pressed={entry.pinned}
								title={entry.pinned ? 'Unpin term' : 'Pin term'}
								aria-label={entry.pinned ? 'Unpin term' : 'Pin term'}
								onclick={() => change(api.togglePin.execute(entry.id))}
								class={cn(
									'inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-[var(--voice-card-bright)] shadow-2xs transition-colors hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
									entry.pinned
										? 'text-[var(--voice-accent-ink)]'
										: 'text-muted-foreground hover:text-foreground',
								)}
							>
								<PinIcon class={entry.pinned ? 'size-3 fill-current' : 'size-3'} />
							</button>

							<button
								type="button"
								title={isAutomaticSource(entry.source)
									? 'Delete and block'
									: 'Delete'}
								aria-label={isAutomaticSource(entry.source)
									? 'Delete and block'
									: 'Delete'}
								onclick={() => remove(entry)}
								class="inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-[var(--voice-card-bright)] text-muted-foreground shadow-2xs transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								<TrashIcon class="size-3" />
							</button>
						</div>
					</li>
				{/each}
			</ul>
		{:else}
			<div class="flex flex-col items-center justify-center gap-2.5 rounded-2xl border border-dashed border-border px-6 py-12 text-center">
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
						class="min-w-[120px] rounded-lg px-4 font-medium"
						onclick={() => (addOpen = true)}
					>
						<PlusIcon class="size-3.5" />
						<span>Add term</span>
					</Button>
				{/if}
			</div>
		{/if}

		{#if settingsOpen}
			<DictionarySettings
				store={store.data}
				close={() => (settingsOpen = false)}
			/>
		{/if}

		<!-- Add Term Modal -->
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
					if (!open) editingId = null;
				}}
			>
				<Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-lg">
					<Dialog.Header>
						<Dialog.Title>Edit term</Dialog.Title>
						<Dialog.Description>
							Your changes are protected during future extractions.
						</Dialog.Description>
					</Dialog.Header>
					{#key editing.id}
						<EntryForm entry={editing} onClose={() => (editingId = null)} />
					{/key}
				</Dialog.Content>
			</Dialog.Root>
		{/if}
	{:else}
		<p role="status" class="text-sm text-muted-foreground">Loading</p>
	{/if}
</main>
