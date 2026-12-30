<script lang="ts">
	import { Input } from '@epicenter/ui/input';
	import {
		PROVIDER_PRESETS,
		type ProviderCard,
		type ProviderPreset,
		type ProviderPresetKind,
	} from '$lib/services/isomorphic/providers';
	import SearchIcon from '@lucide/svelte/icons/search';

	let {
		cards = [],
		onselect,
		showSearch = false,
		compact = false,
	}: {
		cards?: readonly ProviderCard[];
		onselect: (preset: ProviderPreset) => void;
		showSearch?: boolean;
		compact?: boolean;
	} = $props();

	let search = $state('');

	const KIND_SECTIONS: readonly { kind: ProviderPresetKind; title: string }[] = [
		{ kind: 'vendor', title: 'Model Vendors' },
		{ kind: 'relay', title: 'Relays & Aggregators' },
		{ kind: 'local', title: 'Local Gateways' },
	];

	const presetCounts = $derived.by(() => {
		const counts = new Map<string, number>();
		for (const card of cards) {
			if (!card.presetId) continue;
			counts.set(card.presetId, (counts.get(card.presetId) ?? 0) + 1);
		}
		return counts;
	});

	const filteredPresets = $derived.by(() => {
		const q = search.trim().toLowerCase();
		if (!q) return PROVIDER_PRESETS;
		return PROVIDER_PRESETS.filter(
			(preset) =>
				preset.name.toLowerCase().includes(q) ||
				preset.shortName.toLowerCase().includes(q) ||
				preset.id.toLowerCase().includes(q) ||
				preset.note.toLowerCase().includes(q) ||
				preset.baseUrl.toLowerCase().includes(q),
		);
	});
</script>

<div class="space-y-4">
	{#if showSearch}
		<div class="relative">
			<SearchIcon
				class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
			/>
			<Input
				type="text"
				bind:value={search}
				placeholder="Search presets (e.g. DeepSeek, DashScope, OpenRouter, Magpie)..."
				class="pl-8"
			/>
		</div>
	{/if}

	{#each KIND_SECTIONS as section (section.kind)}
		{@const items = filteredPresets.filter((p) => p.kind === section.kind)}
		{#if items.length > 0}
			<div class="space-y-2">
				<h4 class="text-xs font-medium text-muted-foreground">
					{section.title}
				</h4>
				<div
					class={compact
						? 'grid grid-cols-2 gap-2 sm:grid-cols-3'
						: 'grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3'}
				>
					{#each items as preset (preset.id)}
						{@const count = presetCounts.get(preset.id) ?? 0}
						<button
							type="button"
							onclick={() => onselect(preset)}
							class="group flex items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/25 hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							<span
								data-no-translate
								class="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted font-mono text-[11px] font-semibold text-foreground/80"
							>
								{preset.monogram}
							</span>
							<div class="min-w-0 flex-1">
								<div class="flex items-center gap-1.5">
									<span
										class="truncate text-sm font-medium text-foreground"
									>
										{preset.shortName}
									</span>
									{#if count > 0}
										<span
											data-no-translate
											class="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1 font-mono text-[10px] text-secondary-foreground"
										>
											{count}
										</span>
									{/if}
								</div>
								{#if !compact}
									<p class="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
										{preset.note}
									</p>
								{/if}
							</div>
						</button>
					{/each}
				</div>
			</div>
		{/if}
	{/each}

	{#if filteredPresets.length === 0}
		<p class="py-4 text-center text-sm text-muted-foreground">
			No matching presets found.
		</p>
	{/if}
</div>
