<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as DropdownMenu from '@epicenter/ui/dropdown-menu';
	import * as Popover from '@epicenter/ui/popover';
	import { Spinner } from '@epicenter/ui/spinner';
	import { Switch } from '@epicenter/ui/switch';
	import { rpc } from '$lib/query';
	import {
		type ConnectionTestResult,
		extractDisplayHost,
		formatModelDisplayLabel,
		getProviderPreset,
		isLoopbackUrl,
		isSameModelRef,
		type ModelProfile,
		type ModelRef,
		type ModelThinkingEffort,
		type ModelThinkingMode,
		type ProviderCard,
		resolveEffectiveThinkingEffort,
		resolveEffectiveThinkingMode,
		type ThinkingEffortLevel,
		testProviderConnection,
	} from '$lib/services/isomorphic/providers';
	import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import CheckIcon from '@lucide/svelte/icons/check';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import EllipsisIcon from '@lucide/svelte/icons/ellipsis';
	import GripVerticalIcon from '@lucide/svelte/icons/grip-vertical';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlayIcon from '@lucide/svelte/icons/play';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import ZapIcon from '@lucide/svelte/icons/zap';

	let {
		card,
		rank = null,
		canMoveUp = false,
		canMoveDown = false,
		draggable = false,
		isDragging = false,
		dropPosition = null,
		activePolishModel,
		fallbackPolishModel,
		activeExtractorModel,
		onEdit,
		onDuplicate,
		onDelete,
		onToggleEnabled,
		onSetDefault,
		onSetFallback,
		onSetExtractor,
		onSelectCardModel,
		onMoveUp,
		onMoveDown,
		onDragStart,
		onDragOver,
		onDragLeave,
		onDrop,
		onDragEnd,
		onUpdateModel,
	}: {
		card: ProviderCard;
		rank?: number | null;
		canMoveUp?: boolean;
		canMoveDown?: boolean;
		draggable?: boolean;
		isDragging?: boolean;
		dropPosition?: 'before' | 'after' | null;
		activePolishModel: ModelRef | null;
		fallbackPolishModel: ModelRef | null;
		activeExtractorModel: ModelRef | null;
		onEdit: (card: ProviderCard, initialFocus?: 'general' | 'models') => void;
		onDuplicate: (card: ProviderCard) => void;
		onDelete: (card: ProviderCard) => void;
		onToggleEnabled: (card: ProviderCard, enabled: boolean) => void;
		onSetDefault: (ref: ModelRef) => void;
		onSetFallback: (ref: ModelRef | null) => void;
		onSetExtractor: (ref: ModelRef | null) => void;
		onSelectCardModel?: (cardId: string, modelId: string) => void;
		onMoveUp?: (card: ProviderCard) => void;
		onMoveDown?: (card: ProviderCard) => void;
		onDragStart?: (card: ProviderCard, event: DragEvent) => void;
		onDragOver?: (card: ProviderCard, event: DragEvent) => void;
		onDragLeave?: (card: ProviderCard, event: DragEvent) => void;
		onDrop?: (card: ProviderCard, event: DragEvent) => void;
		onDragEnd?: () => void;
		onUpdateModel?: (card: ProviderCard, model: ModelProfile) => void;
	} = $props();

	const SHORT_EFFORT_BADGE: Record<ThinkingEffortLevel, string> = {
		low: 'Low',
		medium: 'Medium',
		high: 'High',
		xhigh: 'XHigh',
	};

	const POPOVER_MODE_PILLS: readonly {
		value: ModelThinkingMode;
		label: string;
	}[] = [
		{ value: 'inherit', label: 'Follow' },
		{ value: 'default', label: 'Default' },
		{ value: 'on', label: 'On' },
		{ value: 'off', label: 'Off' },
	];

	const POPOVER_EFFORT_PILLS: readonly {
		value: ModelThinkingEffort;
		label: string;
		noTranslate?: boolean;
	}[] = [
		{ value: 'inherit', label: 'Default' },
		{ value: 'low', label: 'Low', noTranslate: true },
		{ value: 'medium', label: 'Medium', noTranslate: true },
		{ value: 'high', label: 'High', noTranslate: true },
		{ value: 'xhigh', label: 'XHigh', noTranslate: true },
	];

	function handleQuickModelMode(model: ModelProfile, mode: ModelThinkingMode) {
		if (!onUpdateModel) return;
		const next: ModelProfile = { ...model };
		if (mode === 'inherit') {
			delete next.thinkingMode;
		} else {
			next.thinkingMode = mode;
		}
		onUpdateModel(card, next);
	}

	function handleQuickModelEffort(
		model: ModelProfile,
		effort: ModelThinkingEffort,
	) {
		if (!onUpdateModel) return;
		const next: ModelProfile = { ...model };
		const effectiveMode = resolveEffectiveThinkingMode(card, model);
		if (
			effectiveMode === 'off' &&
			effort !== 'inherit' &&
			effort !== 'default'
		) {
			next.thinkingMode = 'on';
		}
		if (effort === 'inherit') {
			delete next.thinkingEffort;
		} else {
			next.thinkingEffort = effort;
		}
		onUpdateModel(card, next);
	}

	let testingCard = $state(false);
	let cardTestState = $state<{
		updatedAt: string;
		result: ConnectionTestResult;
	} | null>(null);
	let testingModelId = $state<string | null>(null);
	let modelTestStates = $state<
		Record<string, { updatedAt: string; result: ConnectionTestResult }>
	>({});
	let openModelPopover = $state<string | null>(null);
	let pointerStartedInControl = $state(false);

	const cardTestResult = $derived(
		cardTestState?.updatedAt === card.updatedAt ? cardTestState.result : null,
	);

	const preset = $derived(getProviderPreset(card.presetId));
	const monogram = $derived.by(() => {
		if (preset?.monogram) return preset.monogram;
		const clean = card.name.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '');
		return (clean.slice(0, 2) || 'AI').toUpperCase();
	});

	const protocolLabel = $derived(
		card.protocol === 'anthropic'
			? 'Anthropic'
			: card.protocol === 'google-gemini'
				? 'Gemini'
				: 'OpenAI',
	);

	const displayHost = $derived(extractDisplayHost(card.baseUrl));
	const isKeyOptional = $derived(
		Boolean(preset?.apiKeyOptional) || isLoopbackUrl(card.baseUrl),
	);
	const needsApiKey = $derived(!card.apiKey.trim() && !isKeyOptional);

	const isPrimaryCard = $derived(
		card.enabled && activePolishModel?.providerId === card.id,
	);
	const isFallbackCard = $derived(
		card.enabled && fallbackPolishModel?.providerId === card.id,
	);
	const representativeModel = $derived(card.models[0] ?? null);

	function toggleCardFallback() {
		if (!card.enabled || !representativeModel || isPrimaryCard) return;
		if (isFallbackCard) {
			onSetFallback(null);
		} else {
			onSetFallback({
				providerId: card.id,
				modelId: representativeModel.id,
			});
		}
	}

	function handlePointerDown(event: PointerEvent) {
		const target = event.target as HTMLElement | null;
		pointerStartedInControl = Boolean(
			target?.closest(
				'button:not([data-drag-handle]), input, select, textarea, a, [role="switch"], [data-no-drag]',
			),
		);
	}

	function handleDragStart(event: DragEvent) {
		if (!draggable || pointerStartedInControl) {
			event.preventDefault();
			pointerStartedInControl = false;
			return;
		}
		onDragStart?.(card, event);
	}

	function handleDragEndInternal() {
		pointerStartedInControl = false;
		onDragEnd?.();
	}

	async function runCardTest() {
		if (testingCard) return;
		testingCard = true;
		cardTestState = null;
		const testedVersion = card.updatedAt;
		try {
			const res = await testProviderConnection(card);
			cardTestState = { updatedAt: testedVersion, result: res };
		} finally {
			testingCard = false;
		}
	}

	async function runModelTest(modelId: string) {
		if (testingModelId) return;
		testingModelId = modelId;
		const testedVersion = card.updatedAt;
		try {
			const res = await testProviderConnection(card, modelId);
			modelTestStates = {
				...modelTestStates,
				[modelId]: { updatedAt: testedVersion, result: res },
			};
		} finally {
			testingModelId = null;
		}
	}

	async function copyText(text: string) {
		await rpc.text.copyToClipboard.execute({ text });
	}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	draggable={draggable ? 'true' : undefined}
	onpointerdown={handlePointerDown}
	onpointerup={() => (pointerStartedInControl = false)}
	onpointercancel={() => (pointerStartedInControl = false)}
	ondragstart={handleDragStart}
	ondragover={(e) => onDragOver?.(card, e)}
	ondragleave={(e) => onDragLeave?.(card, e)}
	ondrop={(e) => onDrop?.(card, e)}
	ondragend={handleDragEndInternal}
	class={[
		'relative rounded-xl border p-4 transition-all',
		!card.enabled
			? 'border-border/70 bg-card/60 opacity-70'
			: isPrimaryCard
				? 'border-[var(--voice-accent)] bg-[var(--voice-card-bright)] ring-1 ring-[var(--voice-accent-soft)]'
				: isFallbackCard
					? 'border-warning/45 bg-card'
					: 'border-border bg-card',
		isDragging ? 'scale-[0.99] opacity-45' : '',
		dropPosition === 'before'
			? 'before:pointer-events-none before:absolute before:-top-1.5 before:inset-x-2 before:h-0.5 before:rounded-full before:bg-[var(--voice-accent)]'
			: '',
		dropPosition === 'after'
			? 'after:pointer-events-none after:absolute after:-bottom-1.5 after:inset-x-2 after:h-0.5 after:rounded-full after:bg-[var(--voice-accent)]'
			: '',
	]
		.filter(Boolean)
		.join(' ')}
>
	<!-- Row 1: Drag handle, priority rank, identity, and direct controls -->
	<div class="flex flex-wrap items-start justify-between gap-3">
		<div class="flex min-w-0 flex-1 items-start gap-2.5">
			{#if draggable}
				<button
					type="button"
					data-drag-handle
					title="Drag to reorder priority"
					aria-label={`Drag ${card.name} to reorder priority`}
					onkeydown={(e) => {
						if (e.key === 'ArrowUp' && canMoveUp) {
							e.preventDefault();
							onMoveUp?.(card);
						} else if (e.key === 'ArrowDown' && canMoveDown) {
							e.preventDefault();
							onMoveDown?.(card);
						}
					}}
					class="mt-0.5 flex h-8 w-5 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground/75 transition-colors hover:bg-muted hover:text-foreground active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					<GripVerticalIcon class="size-4" />
				</button>
			{/if}

			{#if rank !== null}
				<div
					data-no-translate
					class={isPrimaryCard
						? 'flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--voice-accent)] font-mono text-xs font-bold text-white'
						: 'flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-[var(--voice-surface-low)] font-mono text-xs font-semibold text-muted-foreground'}
				>
					#{rank}
				</div>
			{:else}
				<div
					data-no-translate
					class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted font-mono text-xs font-semibold text-muted-foreground"
				>
					{monogram}
				</div>
			{/if}

			<div class="min-w-0 flex-1 space-y-1">
				<div class="flex flex-wrap items-center gap-1.5">
					<h3
						data-no-translate
						class="truncate text-sm font-semibold text-foreground"
					>
						{card.name}
					</h3>
					<Badge variant="outline" class="h-5 px-1.5 text-[11px] font-normal">
						<span data-no-translate>{protocolLabel}</span>
					</Badge>
					{#if isPrimaryCard}
						<Badge
							class="h-5 rounded-md bg-[var(--voice-accent-soft)] px-1.5 text-[11px] font-semibold text-[var(--voice-accent-ink)] hover:bg-[var(--voice-accent-soft)]"
						>
							Global primary
						</Badge>
					{:else if isFallbackCard}
						<Badge
							class="h-5 rounded-md bg-warning/15 px-1.5 text-[11px] font-semibold text-[var(--voice-warning-ink)] hover:bg-warning/15"
						>
							Sole fallback
						</Badge>
					{/if}
					{#if card.thinkingMode === 'off'}
						<Badge
							variant="secondary"
							class="h-5 px-1.5 text-[11px] font-normal text-muted-foreground"
						>
							Thinking off
						</Badge>
					{:else if card.thinkingMode === 'on'}
						<Badge
							variant="secondary"
							class="h-5 px-1.5 text-[11px] font-normal text-[var(--voice-accent-ink)]"
						>
							<span>Thinking on</span>
							{#if card.thinkingEffort && card.thinkingEffort !== 'default'}
								<span data-no-translate class="ml-1 font-mono text-[10px]">
									{SHORT_EFFORT_BADGE[card.thinkingEffort]}
								</span>
							{/if}
						</Badge>
					{:else if card.thinkingEffort && card.thinkingEffort !== 'default'}
						<Badge
							variant="secondary"
							class="h-5 px-1.5 text-[11px] font-normal text-[var(--voice-accent-ink)]"
						>
							<span>Thinking</span>
							<span data-no-translate class="ml-1 font-mono text-[10px]">
								{SHORT_EFFORT_BADGE[card.thinkingEffort]}
							</span>
						</Badge>
					{/if}
				</div>

				<div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
					{#if card.note}
						<span data-no-translate class="max-w-[220px] truncate text-foreground/80">
							{card.note}
						</span>
					{/if}
					{#if displayHost}
						<span data-no-translate data-no-drag class="truncate font-mono select-text">
							{displayHost}
						</span>
					{:else}
						<span class="text-[var(--voice-warning-ink)]">Base URL not set</span>
					{/if}

					{#if needsApiKey}
						<span class="inline-flex items-center gap-1 text-[var(--voice-warning-ink)]">
							<ShieldAlertIcon class="size-3.5" />
							API key required
						</span>
					{/if}

					{#if cardTestResult}
						{#if cardTestResult.ok}
							<span
								data-no-translate
								class="inline-flex items-center gap-1 font-mono text-success"
							>
								<CheckIcon class="size-3" />
								{cardTestResult.latencyMs}ms
							</span>
						{:else}
							{@const failedResult = cardTestResult}
							<button
								type="button"
								title={failedResult.error}
								onclick={() => copyText(failedResult.rawError)}
								class="inline-flex max-w-[240px] items-center gap-1 truncate text-destructive hover:underline"
							>
								<span data-no-translate class="truncate">
									{failedResult.rawError}
								</span>
							</button>
						{/if}
					{/if}
				</div>
			</div>
		</div>

		<div class="flex shrink-0 items-center gap-1.5">
			{#if card.enabled && !isPrimaryCard && representativeModel}
				<Button
					type="button"
					size="sm"
					variant={isFallbackCard ? 'secondary' : 'outline'}
					aria-pressed={isFallbackCard}
					title={isFallbackCard ? 'Clear fallback model' : 'Set as fallback model'}
					class={isFallbackCard
						? 'h-8 gap-1 border border-warning/35 bg-warning/15 px-2.5 text-xs font-medium text-[var(--voice-warning-ink)] hover:bg-warning/20'
						: 'h-8 gap-1 px-2.5 text-xs'}
					onclick={toggleCardFallback}
				>
					<ShieldCheckIcon class="size-3.5" />
					{isFallbackCard ? 'Fallback ✓' : 'Set fallback'}
				</Button>
			{/if}

			{#if draggable && (canMoveUp || canMoveDown)}
				<div class="flex items-center rounded-lg border border-border/80 bg-[var(--voice-surface-low)]/60 p-0.5">
					<button
						type="button"
						disabled={!canMoveUp}
						title="Move up"
						aria-label={`Move ${card.name} up`}
						onclick={() => onMoveUp?.(card)}
						class="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-card hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
					>
						<ArrowUpIcon class="size-3.5" />
					</button>
					<button
						type="button"
						disabled={!canMoveDown}
						title="Move down"
						aria-label={`Move ${card.name} down`}
						onclick={() => onMoveDown?.(card)}
						class="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-card hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
					>
						<ArrowDownIcon class="size-3.5" />
					</button>
				</div>
			{/if}

			<Button
				type="button"
				size="sm"
				variant="outline"
				class="h-8 px-2.5 text-xs"
				disabled={testingCard || !card.baseUrl.trim()}
				onclick={runCardTest}
			>
				{#if testingCard}
					<Spinner class="size-3.5" />
				{:else}
					<ZapIcon class="size-3.5" />
				{/if}
				Test
			</Button>

			<Button
				type="button"
				size="sm"
				variant="outline"
				class="h-8 px-2.5 text-xs"
				onclick={() => onEdit(card, 'general')}
			>
				<PencilIcon class="size-3.5" />
				Edit
			</Button>

			<DropdownMenu.Root>
				<DropdownMenu.Trigger>
					{#snippet child({ props })}
						<Button
							{...props}
							type="button"
							size="icon"
							variant="ghost"
							class="size-8"
							aria-label="More provider actions"
						>
							<EllipsisIcon class="size-4" />
						</Button>
					{/snippet}
				</DropdownMenu.Trigger>
				<DropdownMenu.Content align="end">
					<DropdownMenu.Item onclick={() => onEdit(card, 'models')}>
						<PlusIcon class="size-4" />
						Manage models
					</DropdownMenu.Item>
					<DropdownMenu.Item onclick={() => onDuplicate(card)}>
						<CopyIcon class="size-4" />
						Duplicate card
					</DropdownMenu.Item>
					<DropdownMenu.Separator />
					<DropdownMenu.Item
						class="text-destructive focus:text-destructive"
						onclick={() => onDelete(card)}
					>
						<TrashIcon class="size-4" />
						Delete card
					</DropdownMenu.Item>
				</DropdownMenu.Content>
			</DropdownMenu.Root>

			<div class="pl-1">
				<Switch
					checked={card.enabled}
					onCheckedChange={(checked) => onToggleEnabled(card, checked)}
					aria-label={`Toggle ${card.name}`}
				/>
			</div>
		</div>
	</div>

	<!-- Row 2: Saved models strip with Popover action menus -->
	<div class="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-3">
		{#each card.models as model, modelIdx (model.id)}
			{@const ref = { providerId: card.id, modelId: model.id }}
			{@const isDefault = isSameModelRef(activePolishModel, ref)}
			{@const isFallback = isSameModelRef(fallbackPolishModel, ref)}
			{@const isExtractor = isSameModelRef(activeExtractorModel, ref)}
			{@const isCardActive = modelIdx === 0}
			{@const effectiveMode = resolveEffectiveThinkingMode(card, model)}
			{@const effectiveEffort = resolveEffectiveThinkingEffort(card, model)}
			{@const rawModelTest = modelTestStates[model.id]}
			{@const testRes =
				rawModelTest?.updatedAt === card.updatedAt ? rawModelTest.result : null}
			{@const display = formatModelDisplayLabel(model)}

			<Popover.Root
				open={openModelPopover === model.id}
				onOpenChange={(open) => {
					openModelPopover = open ? model.id : null;
				}}
			>
				<Popover.Trigger>
					{#snippet child({ props })}
						<button
							{...props}
							type="button"
							title={model.id}
							class={isDefault
								? 'inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-[var(--voice-accent)]/40 bg-[var(--voice-accent-soft)] px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--voice-accent-soft)]/80'
								: isFallback
									? 'inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-warning/40 bg-warning/10 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-warning/15'
									: isCardActive && card.enabled
										? 'inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-foreground/20 bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/60'
										: 'inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-border bg-background/70 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground'}
						>
							{#if isCardActive && card.enabled}
								<span
									aria-hidden="true"
									class={isDefault
										? 'size-1.5 shrink-0 rounded-full bg-[var(--voice-accent)]'
										: isFallback
											? 'size-1.5 shrink-0 rounded-full bg-warning'
											: 'size-1.5 shrink-0 rounded-full bg-foreground/55'}
								></span>
							{/if}
							<span data-no-translate class="max-w-[220px] truncate font-mono text-[11px]">
								{display}
							</span>
							{#if isDefault}
								<span class="rounded bg-[var(--voice-accent)]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--voice-accent-ink)]">
									Default
								</span>
							{:else if isFallback}
								<span class="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--voice-warning-ink)]">
									Fallback
								</span>
							{/if}
							{#if isExtractor}
								<span class="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
									Extractor
								</span>
							{/if}
							{#if effectiveMode === 'off' && (model.thinkingMode === 'off' || card.thinkingMode !== 'off')}
								<span class="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
									Thinking off
								</span>
							{:else if effectiveMode === 'on'}
								<span class="inline-flex items-center gap-0.5 rounded bg-[var(--voice-accent)]/12 px-1.5 py-0.5 text-[10px] font-medium text-[var(--voice-accent-ink)]">
									{#if effectiveEffort !== 'default'}
										<span>Thinking</span>
										<span data-no-translate class="font-mono">
											{SHORT_EFFORT_BADGE[effectiveEffort]}
										</span>
									{:else}
										<span>Thinking on</span>
									{/if}
								</span>
							{:else if effectiveEffort !== 'default'}
								<span class="inline-flex items-center gap-0.5 rounded bg-[var(--voice-accent)]/12 px-1.5 py-0.5 text-[10px] font-medium text-[var(--voice-accent-ink)]">
									<span>Thinking</span>
									<span data-no-translate class="font-mono">
										{SHORT_EFFORT_BADGE[effectiveEffort]}
									</span>
								</span>
							{/if}
							{#if testRes?.ok}
								<span
									data-no-translate
									class="font-mono text-[10px] text-success"
								>
									{testRes.latencyMs}ms
								</span>
							{:else if testRes && !testRes.ok}
								<span class="text-[10px] text-destructive">Failed</span>
							{/if}
						</button>
					{/snippet}
				</Popover.Trigger>

				<Popover.Content align="start" class="w-80 p-1.5">
					<div class="border-b border-border/60 px-2 py-1.5">
						<div data-no-translate class="truncate font-mono text-xs font-medium">
							{model.id}
						</div>
						{#if model.label && model.label !== model.id}
							<div data-no-translate class="truncate text-[11px] text-muted-foreground">
								{model.label}
							</div>
						{/if}
					</div>

					{#if onUpdateModel}
						{@const selectedMode = model.thinkingMode ?? 'inherit'}
						{@const selectedEffort =
							model.thinkingEffort && model.thinkingEffort !== 'default'
								? model.thinkingEffort
								: 'inherit'}
						<div class="space-y-1.5 border-b border-border/60 px-2 py-2">
							<div class="flex items-center justify-between gap-1.5">
								<span class="text-[11px] text-muted-foreground">Thinking</span>
								<div class="inline-flex rounded-md border border-border/70 bg-muted/40 p-0.5">
									{#each POPOVER_MODE_PILLS as pill (pill.value)}
										<button
											type="button"
											onclick={() => handleQuickModelMode(model, pill.value)}
											class={selectedMode === pill.value
												? 'rounded px-1.5 py-0.5 text-[11px] font-medium bg-background text-foreground shadow-2xs'
												: 'rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground'}
										>
											{pill.label}
										</button>
									{/each}
								</div>
							</div>

							{#if effectiveMode !== 'off'}
								<div class="flex items-center justify-between gap-1.5">
									<span class="text-[11px] text-muted-foreground">Level</span>
									<div class="inline-flex rounded-md border border-border/70 bg-muted/40 p-0.5">
										{#each POPOVER_EFFORT_PILLS as pill (pill.value)}
											<button
												type="button"
												onclick={() =>
													handleQuickModelEffort(model, pill.value)}
												class={selectedEffort === pill.value
													? 'rounded px-1.5 py-0.5 text-[10.5px] font-medium bg-background text-foreground shadow-2xs'
													: 'rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:text-foreground'}
											>
												{#if pill.noTranslate}
													<span data-no-translate class="font-mono">
														{pill.label}
													</span>
												{:else}
													{pill.label}
												{/if}
											</button>
										{/each}
									</div>
								</div>
							{/if}
						</div>
					{/if}

					<div class="mt-1 flex flex-col gap-0.5">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="h-8 justify-start px-2 text-xs font-normal"
							disabled={!card.enabled || isDefault}
							onclick={() => {
								onSetDefault(ref);
								openModelPopover = null;
							}}
						>
							<CheckIcon class="size-3.5" />
							{isDefault
								? 'Current default model'
								: 'Promote to global primary (#1)'}
						</Button>

						{#if !isCardActive && !isPrimaryCard && onSelectCardModel}
							<Button
								type="button"
								variant="ghost"
								size="sm"
								class="h-8 justify-start px-2 text-xs font-normal"
								disabled={!card.enabled}
								onclick={() => {
									onSelectCardModel(card.id, model.id);
									openModelPopover = null;
								}}
							>
								<ArrowUpIcon class="size-3.5 opacity-70" />
								Use as this card's active model
							</Button>
						{/if}

						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="h-8 justify-start px-2 text-xs font-normal"
							disabled={!card.enabled || isDefault}
							onclick={() => {
								onSetFallback(isFallback ? null : ref);
								openModelPopover = null;
							}}
						>
							<ShieldCheckIcon class="size-3.5" />
							{isFallback ? 'Clear fallback model' : 'Set as fallback model'}
						</Button>

						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="h-8 justify-start px-2 text-xs font-normal"
							disabled={!card.enabled}
							onclick={() => {
								onSetExtractor(isExtractor ? null : ref);
								openModelPopover = null;
							}}
						>
							<CheckIcon class="size-3.5 opacity-60" />
							{isExtractor
								? 'Follow default polish model'
								: 'Set as dictionary extractor'}
						</Button>

						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="h-8 justify-start px-2 text-xs font-normal"
							disabled={testingModelId === model.id || !card.baseUrl.trim()}
							onclick={() => runModelTest(model.id)}
						>
							{#if testingModelId === model.id}
								<Spinner class="size-3.5" />
							{:else}
								<PlayIcon class="size-3.5" />
							{/if}
							Test this model
						</Button>

						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="h-8 justify-start px-2 text-xs font-normal"
							onclick={() => {
								void copyText(model.id);
								openModelPopover = null;
							}}
						>
							<CopyIcon class="size-3.5" />
							Copy model ID
						</Button>

						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="h-8 justify-start px-2 text-xs font-normal"
							onclick={() => {
								openModelPopover = null;
								onEdit(card, 'models');
							}}
						>
							<PencilIcon class="size-3.5" />
							Edit model settings
						</Button>
					</div>

					{#if testRes}
						<div class="mt-1.5 border-t border-border/60 px-2 pt-1.5 text-[11px]">
							{#if testRes.ok}
								<span data-no-translate class="font-mono text-success">
									OK · {testRes.latencyMs}ms
								</span>
							{:else}
								<div class="space-y-1">
									<p data-no-translate class="break-words text-destructive">
										{testRes.error}
									</p>
									<button
										type="button"
										class="text-[11px] text-muted-foreground underline hover:text-foreground"
										onclick={() => copyText(testRes.rawError)}
									>
										Copy error
									</button>
								</div>
							{/if}
						</div>
					{/if}
				</Popover.Content>
			</Popover.Root>
		{:else}
			<span class="text-xs text-muted-foreground">No models saved yet.</span>
		{/each}

		<Button
			type="button"
			variant="ghost"
			size="sm"
			class="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
			onclick={() => onEdit(card, 'models')}
		>
			<PlusIcon class="size-3.5" />
			Add model
		</Button>
	</div>
</div>
