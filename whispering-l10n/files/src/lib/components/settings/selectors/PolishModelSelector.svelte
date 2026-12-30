<script lang="ts">
	import { goto } from '$app/navigation';
	import { Button } from '@epicenter/ui/button';
	import * as Command from '@epicenter/ui/command';
	import * as Popover from '@epicenter/ui/popover';
	import { useCombobox } from '@epicenter/ui/hooks';
	import {
		findCardAndModel,
		formatModelDisplayLabel,
		getProviderPreset,
		isLoopbackUrl,
		isSameModelRef,
		type ModelRef,
		type ProviderCard,
	} from '$lib/services/isomorphic/providers';
	import {
		ensureProvidersMigrated,
		providers,
	} from '$lib/stores/providers.svelte';
	import { cn } from '@epicenter/ui/utils';
	import CheckIcon from '@lucide/svelte/icons/check';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import WandIcon from '@lucide/svelte/icons/wand';
	import { onMount } from 'svelte';

	let {
		class: className,
		paused = false,
		onSelectModel,
	}: {
		class?: string;
		paused?: boolean;
		onSelectModel?: (ref: ModelRef) => void;
	} = $props();

	onMount(() => {
		void ensureProvidersMigrated();
	});

	function cardNeedsConfig(card: ProviderCard): boolean {
		if (!card.baseUrl.trim()) return true;
		const preset = getProviderPreset(card.presetId);
		const keyOptional =
			Boolean(preset?.apiKeyOptional) || isLoopbackUrl(card.baseUrl);
		return !keyOptional && !card.apiKey.trim();
	}

	const enabledCards = $derived(
		providers.value.cards.filter((c) => c.enabled && c.models.length > 0),
	);
	const activeRef = $derived(providers.value.activePolishModel);
	const fallbackRef = $derived(providers.value.fallbackPolishModel);

	const activeResolved = $derived(
		activeRef ? findCardAndModel(providers.value.cards, activeRef) : null,
	);
	const isConfigured = $derived(
		Boolean(
			activeResolved &&
				activeResolved.card.enabled &&
				activeResolved.model &&
				!cardNeedsConfig(activeResolved.card),
		),
	);

	const modelChoices = $derived.by(() =>
		enabledCards.flatMap((card) => {
			const isLocal = isLoopbackUrl(card.baseUrl);
			const incomplete = cardNeedsConfig(card);
			return card.models.map((model) => {
				const ref: ModelRef = { providerId: card.id, modelId: model.id };
				return {
					card,
					model,
					ref,
					displayLabel: formatModelDisplayLabel(model),
					isLocal,
					incomplete,
					isPrimary: isSameModelRef(activeRef, ref),
					isFallback: isSameModelRef(fallbackRef, ref),
				};
			});
		}),
	);

	const combobox = useCombobox();
</script>

<Popover.Root bind:open={combobox.open}>
	<Popover.Trigger bind:ref={combobox.triggerRef}>
		{#snippet child({ props })}
			<Button
				{...props}
				class={cn(
					'relative text-muted-foreground hover:text-foreground',
					className,
				)}
				tooltip={isConfigured
					? 'Switch global polish model'
					: 'Configure global polish model'}
				aria-label={isConfigured
					? 'Switch global polish model'
					: 'Configure global polish model'}
				role="combobox"
				aria-expanded={combobox.open}
				variant="ghost"
				size="icon"
			>
				{#if paused}
					<WandIcon class="size-4 opacity-55" />
				{:else}
					<SparklesIcon class={cn('size-4', !isConfigured && 'opacity-60')} />
				{/if}
				{#if !isConfigured && !paused}
					<span
						class="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-warning"
					></span>
				{/if}
			</Button>
		{/snippet}
	</Popover.Trigger>

	<Popover.Content class="w-72 p-0" align="end">
		<Command.Root loop>
			<Command.Input placeholder="Search polish models..." class="h-9 text-sm" />
			<Command.List class="max-h-[45vh]">
				<Command.Empty>
					{modelChoices.length === 0
						? 'No enabled API models configured yet.'
						: 'No polish model found.'}
				</Command.Empty>

				{#if modelChoices.length > 0}
					<Command.Group heading="Global Primary Model (#1)">
						{#each modelChoices as item (`${item.ref.providerId}::${item.ref.modelId}`)}
							<Command.Item
								value={`${item.displayLabel} ${item.model.id} ${item.card.name} ${item.card.note ?? ''} ${item.card.baseUrl} ${item.card.id}`}
								onSelect={() => {
									providers.promoteModelToPrimary(item.ref);
									onSelectModel?.(item.ref);
									combobox.closeAndFocusTrigger();
								}}
								class="flex items-center gap-2 px-2 py-2"
							>
								<CheckIcon
									class={cn('size-3.5 shrink-0', {
										'text-transparent': !item.isPrimary,
									})}
								/>
								<div class="min-w-0 flex-1">
									<div class="flex items-center gap-1.5">
										<span
											data-no-translate
											class="truncate font-mono text-xs font-medium"
										>
											{item.displayLabel}
										</span>
										{#if item.isFallback && !item.isPrimary}
											<span class="shrink-0 rounded bg-warning/15 px-1 py-0.5 text-[10px] font-medium text-[var(--voice-warning-ink)]">
												Fallback
											</span>
										{/if}
										{#if item.isLocal}
											<span class="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
												Local
											</span>
										{/if}
									</div>
									<div
										data-no-translate
										class="truncate text-xs text-muted-foreground"
									>
										{item.card.name}{item.card.note ? ` · ${item.card.note}` : ''}
									</div>
									{#if item.incomplete}
										<span class="text-xs text-[var(--voice-warning-ink)]">
											Configuration required
										</span>
									{/if}
								</div>
							</Command.Item>
						{/each}
					</Command.Group>
				{/if}

				<Command.Separator />

				<Command.Group>
					<Command.Item
						value="manage api configuration priority fallback settings"
						onSelect={() => {
							combobox.closeAndFocusTrigger();
							void goto('/settings/api-keys');
						}}
						class="flex items-center gap-2 px-2 py-2 text-muted-foreground"
					>
						<SettingsIcon class="size-3.5" />
						<span class="text-xs font-medium">Manage API priority &amp; fallback</span>
					</Command.Item>
				</Command.Group>
			</Command.List>
		</Command.Root>
	</Popover.Content>
</Popover.Root>
