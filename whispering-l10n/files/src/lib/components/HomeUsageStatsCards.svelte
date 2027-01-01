<script lang="ts">
	import { rpc } from '$lib/query';
	import {
		selectUsageStatsSnapshot,
		toLocalDateKey,
	} from '$lib/services/isomorphic/usage-stats';
	import { createPersistedState } from '@epicenter/svelte-utils';
	import ArrowLeftRightIcon from '@lucide/svelte/icons/arrow-left-right';
	import CalendarDaysIcon from '@lucide/svelte/icons/calendar-days';
	import MessageSquareTextIcon from '@lucide/svelte/icons/message-square-text';
	import MicIcon from '@lucide/svelte/icons/mic';
	import { createQuery } from '@tanstack/svelte-query';
	import { type } from 'arktype';
	import { onDestroy, onMount } from 'svelte';

	const usageStatsQuery = createQuery(() => rpc.usageStats.load.options);

	const todayMetricMode = createPersistedState({
		key: 'whispering-home-today-metric',
		schema: type("'words' | 'count'"),
		onParseError: () => 'words' as const,
	});

	let todayDateKey = $state(toLocalDateKey());
	let midnightTimer: ReturnType<typeof setTimeout> | undefined;

	function refreshTodayDateKey() {
		const next = toLocalDateKey();
		if (next !== todayDateKey) {
			todayDateKey = next;
		}
	}

	function scheduleMidnightRollover() {
		if (midnightTimer) clearTimeout(midnightTimer);
		const now = new Date();
		const nextMidnight = new Date(
			now.getFullYear(),
			now.getMonth(),
			now.getDate() + 1,
			0,
			0,
			1,
		);
		const delayMs = Math.max(1_000, nextMidnight.getTime() - now.getTime());
		midnightTimer = setTimeout(() => {
			refreshTodayDateKey();
			scheduleMidnightRollover();
		}, delayMs);
	}

	onMount(() => {
		scheduleMidnightRollover();
		const handleFocus = () => refreshTodayDateKey();
		const handleVisibility = () => {
			if (document.visibilityState === 'visible') {
				refreshTodayDateKey();
			}
		};
		window.addEventListener('focus', handleFocus);
		document.addEventListener('visibilitychange', handleVisibility);
		return () => {
			window.removeEventListener('focus', handleFocus);
			document.removeEventListener('visibilitychange', handleVisibility);
		};
	});

	onDestroy(() => {
		if (midnightTimer) clearTimeout(midnightTimer);
	});

	const snapshot = $derived(
		selectUsageStatsSnapshot(usageStatsQuery.data, todayDateKey),
	);
	const isShowingTodayCount = $derived(todayMetricMode.value === 'count');

	const formattedTotalWords = $derived(snapshot.totalWords.toLocaleString());
	const formattedTotalDictations = $derived(
		snapshot.totalDictations.toLocaleString(),
	);
	const formattedTodayWords = $derived(snapshot.todayWords.toLocaleString());
	const formattedTodayDictations = $derived(
		snapshot.todayDictations.toLocaleString(),
	);

	const totalDictationsBadge = $derived(
		`${formattedTotalDictations} ${snapshot.totalDictations === 1 ? 'total dictation' : 'total dictations'}`,
	);
	const todayDictationsBadge = $derived(
		`${formattedTodayDictations} ${snapshot.todayDictations === 1 ? 'dictation today' : 'dictations today'}`,
	);
	const todayWordsBadge = $derived(
		`${formattedTodayWords} ${snapshot.todayWords === 1 ? 'word today' : 'words today'}`,
	);

	function toggleTodayMetric() {
		todayMetricMode.value = isShowingTodayCount ? 'words' : 'count';
	}
</script>

<section
	aria-label="Usage overview"
	class="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
>
	<!-- Card 1: Lifetime Cumulative Words -->
	<a
		href="/recordings"
		title="View all recordings"
		class="voice-tonal-card group flex items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
	>
		<div class="flex min-w-0 items-center gap-3">
			<span
				class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--voice-accent-soft)] text-[var(--voice-accent-ink)]"
			>
				<MessageSquareTextIcon class="size-[17px]" />
			</span>
			<div class="min-w-0">
				<p class="truncate text-[11.5px] font-medium leading-tight text-muted-foreground">
					Total words
				</p>
				<div class="mt-0.5 flex items-baseline gap-1.5">
					<span
						class="font-mono text-2xl font-bold leading-none tracking-tight tabular-nums text-foreground"
						data-no-translate
					>
						{formattedTotalWords}
					</span>
					<span class="text-xs font-medium text-muted-foreground">words</span>
				</div>
			</div>
		</div>

		<span
			class="shrink-0 rounded-full bg-[var(--voice-surface-low)] px-2.5 py-1 font-mono text-[11px] tabular-nums text-muted-foreground"
		>
			{totalDictationsBadge}
		</span>
	</a>

	<!-- Card 2: Today's Words (default) <-> Today's Dictations (click to toggle) -->
	<button
		type="button"
		onclick={toggleTodayMetric}
		aria-pressed={isShowingTodayCount}
		title={isShowingTodayCount
			? "Click to switch to today's words"
			: "Click to switch to today's usage count"}
		class="voice-tonal-card group flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
	>
		<div class="flex min-w-0 items-center gap-3">
			<span
				class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--voice-surface-low)] text-foreground"
			>
				{#if isShowingTodayCount}
					<MicIcon class="size-[17px]" />
				{:else}
					<CalendarDaysIcon class="size-[17px]" />
				{/if}
			</span>
			<div class="min-w-0">
				{#if isShowingTodayCount}
					<p class="truncate text-[11.5px] font-medium leading-tight text-muted-foreground">
						Today's dictations
					</p>
					<div class="mt-0.5 flex items-baseline gap-1.5">
						<span
							class="font-mono text-2xl font-bold leading-none tracking-tight tabular-nums text-foreground"
							data-no-translate
						>
							{formattedTodayDictations}
						</span>
						<span class="text-xs font-medium text-muted-foreground">times</span>
					</div>
				{:else}
					<p class="truncate text-[11.5px] font-medium leading-tight text-muted-foreground">
						Today's words
					</p>
					<div class="mt-0.5 flex items-baseline gap-1.5">
						<span
							class="font-mono text-2xl font-bold leading-none tracking-tight tabular-nums text-foreground"
							data-no-translate
						>
							{formattedTodayWords}
						</span>
						<span class="text-xs font-medium text-muted-foreground">words</span>
					</div>
				{/if}
			</div>
		</div>

		<span
			class="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--voice-surface-low)] px-2.5 py-1 text-[11px] text-muted-foreground transition-colors group-hover:text-foreground"
		>
			{#if isShowingTodayCount}
				<span class="font-mono tabular-nums">{todayWordsBadge}</span>
			{:else}
				<span class="font-mono tabular-nums">{todayDictationsBadge}</span>
			{/if}
			<ArrowLeftRightIcon
				class="size-3 shrink-0 opacity-55 transition-opacity group-hover:opacity-100"
			/>
		</span>
	</button>
</section>
