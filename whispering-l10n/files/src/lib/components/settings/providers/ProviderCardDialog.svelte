<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Collapsible from '@epicenter/ui/collapsible';
	import * as Dialog from '@epicenter/ui/dialog';
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import * as Select from '@epicenter/ui/select';
	import { Separator } from '@epicenter/ui/separator';
	import { Spinner } from '@epicenter/ui/spinner';
	import { Textarea } from '@epicenter/ui/textarea';
	import { untrack } from 'svelte';
	import { rpc } from '$lib/query';
	import {
		type ApiProtocol,
		type CardThinkingEffort,
		type CardThinkingMode,
		clampTimeoutMs,
		cloneProviderCard,
		type ConnectionTestResult,
		DEFAULT_PROVIDER_TIMEOUT_MS,
		type DiscoveredModel,
		fetchProviderModels,
		formatThinkingPatchPreview,
		getProviderPreset,
		isLoopbackUrl,
		type ModelProfile,
		type ModelThinkingEffort,
		type ModelThinkingMode,
		type PresetRecommendedModel,
		parseExtraBodyJson,
		type ProviderCard,
		resolveCompletionEndpoint,
		resolveEffectiveThinkingEffort,
		resolveEffectiveThinkingMode,
		testProviderConnection,
		type ThinkingOffStrategy,
		validateExtraHeader,
	} from '$lib/services/isomorphic/providers';
	import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import EyeIcon from '@lucide/svelte/icons/eye';
	import EyeOffIcon from '@lucide/svelte/icons/eye-off';
	import PlayIcon from '@lucide/svelte/icons/play';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import SearchIcon from '@lucide/svelte/icons/search';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import ZapIcon from '@lucide/svelte/icons/zap';

	type HeaderRow = { key: string; value: string };

	let {
		card,
		isNew = false,
		initialFocus = 'general',
		onSave,
		onClose,
	}: {
		card: ProviderCard;
		isNew?: boolean;
		initialFocus?: 'general' | 'models';
		onSave: (saved: ProviderCard) => void;
		onClose: () => void;
	} = $props();

	const initialCard = untrack(() => cloneProviderCard(card));

	let name = $state(initialCard.name);
	let note = $state(initialCard.note ?? '');
	let protocol = $state<ApiProtocol>(initialCard.protocol);
	let baseUrl = $state(initialCard.baseUrl);
	let apiKey = $state(initialCard.apiKey);
	let showApiKey = $state(false);
	let thinkingMode = $state<CardThinkingMode>(initialCard.thinkingMode);
	let thinkingEffort = $state<CardThinkingEffort>(
		initialCard.thinkingEffort ?? 'default',
	);
	let thinkingOffStrategy = $state<ThinkingOffStrategy>(
		initialCard.thinkingOffStrategy,
	);
	let timeoutMs = $state(String(initialCard.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS));
	let headerRows = $state<HeaderRow[]>(
		Object.entries(initialCard.extraHeaders ?? {}).map(([key, value]) => ({
			key,
			value,
		})),
	);
	let extraBodyText = $state(
		initialCard.extraBody ? JSON.stringify(initialCard.extraBody, null, 2) : '',
	);
	let models = $state<ModelProfile[]>(initialCard.models);
	let modelExtraBodyDrafts = $state<Record<string, string>>(
		Object.fromEntries(
			initialCard.models
				.filter((m) => m.extraBody)
				.map((m) => [m.id, JSON.stringify(m.extraBody, null, 2)]),
		),
	);
	let expandedModelId = $state<string | null>(null);
	let advancedOpen = $state(false);

	// Add manual model inputs
	let newModelId = $state('');
	let newModelLabel = $state('');

	// Fetched models discovery state
	let fetchingModels = $state(false);
	let fetchModelsError = $state<string | null>(null);
	let discoveredModels = $state<DiscoveredModel[] | null>(null);
	let discoveredSearch = $state('');

	// Connection & per-model test state
	let testingConnection = $state(false);
	let connectionTestResult = $state<ConnectionTestResult | null>(null);
	let testingModelId = $state<string | null>(null);
	let modelTestResults = $state<Record<string, ConnectionTestResult>>({});

	let formError = $state<string | null>(null);

	const preset = $derived(getProviderPreset(initialCard.presetId));
	const isKeyOptional = $derived(
		Boolean(preset?.apiKeyOptional) || isLoopbackUrl(baseUrl),
	);

	const resolvedEndpointPreview = $derived(
		resolveCompletionEndpoint(
			protocol,
			baseUrl,
			models[0]?.id || '<model>',
		),
	);

	const thinkingPatchPreview = $derived(
		formatThinkingPatchPreview({
			protocol,
			strategy: thinkingOffStrategy,
			mode: thinkingMode,
			effort: thinkingEffort,
			modelId: models[0]?.id,
		}),
	);

	const existingModelIds = $derived(new Set(models.map((m) => m.id)));

	const filteredDiscovered = $derived.by(() => {
		if (!discoveredModels) return [];
		const q = discoveredSearch.trim().toLowerCase();
		if (!q) return discoveredModels;
		return discoveredModels.filter(
			(m) =>
				m.id.toLowerCase().includes(q) ||
				(m.label?.toLowerCase().includes(q) ?? false),
		);
	});

	const missingRecommended = $derived(
		(preset?.recommendedModels ?? []).filter(
			(m) => !existingModelIds.has(m.id),
		),
	);

	const PROTOCOL_OPTIONS: readonly { value: ApiProtocol; label: string }[] = [
		{ value: 'openai-compatible', label: 'OpenAI-Compatible (/chat/completions)' },
		{ value: 'anthropic', label: 'Anthropic (/messages)' },
		{ value: 'google-gemini', label: 'Google Gemini (:generateContent)' },
	];

	const STRATEGY_OPTIONS: readonly {
		value: ThinkingOffStrategy;
		label: string;
	}[] = [
		{
			value: 'enable_thinking_false',
			label: 'enable_thinking (DashScope / Qwen / SiliconFlow)',
		},
		{
			value: 'thinking_type_disabled',
			label: 'thinking.type (Volcengine Ark / Zhipu GLM / DeepSeek)',
		},
		{
			value: 'reasoning_effort_none',
			label: 'reasoning_effort (OpenAI / OpenRouter / Groq)',
		},
		{
			value: 'reasoning_effort_low',
			label: 'reasoning_effort: low fallback (xAI Grok)',
		},
		{
			value: 'chat_template_kwargs_false',
			label: 'chat_template_kwargs.enable_thinking (vLLM / SGLang)',
		},
	];

	const CARD_THINKING_MODE_OPTIONS: readonly {
		value: CardThinkingMode;
		label: string;
	}[] = [
		{ value: 'default', label: 'Provider default (pure payload)' },
		{ value: 'on', label: 'Enable thinking' },
		{ value: 'off', label: 'Disable thinking (lower latency)' },
	];

	const CARD_EFFORT_OPTIONS: readonly {
		value: CardThinkingEffort;
		label: string;
	}[] = [
		{ value: 'default', label: 'Model default level' },
		{ value: 'low', label: 'Low (Fast polish)' },
		{ value: 'medium', label: 'Medium' },
		{ value: 'high', label: 'High' },
		{ value: 'xhigh', label: 'XHigh' },
	];

	const MODEL_THINKING_MODE_OPTIONS: readonly {
		value: ModelThinkingMode;
		label: string;
	}[] = [
		{ value: 'inherit', label: 'Follow card' },
		{ value: 'default', label: 'Server default' },
		{ value: 'on', label: 'Thinking on' },
		{ value: 'off', label: 'Thinking off' },
	];

	const MODEL_EFFORT_OPTIONS: readonly {
		value: ModelThinkingEffort;
		label: string;
		shortLabel: string;
	}[] = [
		{ value: 'inherit', label: 'Follow card level', shortLabel: 'Default level' },
		{ value: 'default', label: 'Model default level', shortLabel: 'Default level' },
		{ value: 'low', label: 'Low', shortLabel: 'Low' },
		{ value: 'medium', label: 'Medium', shortLabel: 'Medium' },
		{ value: 'high', label: 'High', shortLabel: 'High' },
		{ value: 'xhigh', label: 'XHigh', shortLabel: 'XHigh' },
	];

	function buildDraftCard(): { ok: true; card: ProviderCard } | { ok: false; error: string } {
		const trimmedName = name.trim();
		if (!trimmedName) {
			return { ok: false, error: 'Provider name is required.' };
		}
		const trimmedBaseUrl = baseUrl.trim();
		if (!trimmedBaseUrl) {
			return { ok: false, error: 'Base URL is required.' };
		}

		// Validate custom headers
		const extraHeaders: Record<string, string> = {};
		for (const row of headerRows) {
			const k = row.key.trim();
			const v = row.value.trim();
			if (!k && !v) continue;
			const err = validateExtraHeader(k, v);
			if (err) {
				advancedOpen = true;
				return { ok: false, error: err };
			}
			extraHeaders[k] = v;
		}

		// Validate card-level extraBody
		const parsedCardBody = parseExtraBodyJson(extraBodyText);
		if (!parsedCardBody.ok) {
			advancedOpen = true;
			return { ok: false, error: parsedCardBody.error };
		}

		// Validate per-model extraBody overrides
		const sanitizedModels: ModelProfile[] = [];
		const seen = new Set<string>();
		for (const m of models) {
			const id = m.id.trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);

			const rawModelExtra = modelExtraBodyDrafts[id] ?? '';
			const parsedModelBody = parseExtraBodyJson(rawModelExtra);
			if (!parsedModelBody.ok) {
				expandedModelId = id;
				return {
					ok: false,
					error: `Model "${id}": ${parsedModelBody.error}`,
				};
			}

			const cleanModel: ModelProfile = { id };
			if (m.label?.trim()) cleanModel.label = m.label.trim();
			if (m.thinkingMode && m.thinkingMode !== 'inherit') {
				cleanModel.thinkingMode = m.thinkingMode;
			}
			if (m.thinkingEffort && m.thinkingEffort !== 'inherit') {
				cleanModel.thinkingEffort = m.thinkingEffort;
			}
			if (parsedModelBody.value) {
				cleanModel.extraBody = parsedModelBody.value;
			}
			sanitizedModels.push(cleanModel);
		}

		const parsedTimeout = Number(timeoutMs);
		const finalTimeout = clampTimeoutMs(
			Number.isFinite(parsedTimeout) ? parsedTimeout : DEFAULT_PROVIDER_TIMEOUT_MS,
		);

		const now = new Date().toISOString();
		const built: ProviderCard = {
			id: initialCard.id,
			name: trimmedName,
			...(note.trim() ? { note: note.trim() } : {}),
			...(initialCard.presetId ? { presetId: initialCard.presetId } : {}),
			protocol,
			baseUrl: trimmedBaseUrl,
			apiKey,
			enabled: initialCard.enabled,
			models: sanitizedModels,
			thinkingMode,
			...(thinkingEffort !== 'default' ? { thinkingEffort } : {}),
			thinkingOffStrategy,
			...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
			...(parsedCardBody.value ? { extraBody: parsedCardBody.value } : {}),
			...(finalTimeout !== DEFAULT_PROVIDER_TIMEOUT_MS
				? { timeoutMs: finalTimeout }
				: {}),
			createdAt: initialCard.createdAt || now,
			updatedAt: now,
		};

		return { ok: true, card: built };
	}

	function addManualModel() {
		const id = newModelId.trim();
		if (!id) return;
		if (models.some((m) => m.id === id)) {
			newModelId = '';
			newModelLabel = '';
			return;
		}
		const label = newModelLabel.trim();
		models = [...models, label ? { id, label } : { id }];
		newModelId = '';
		newModelLabel = '';
	}

	function toggleDiscoveredModel(discovered: DiscoveredModel) {
		if (existingModelIds.has(discovered.id)) {
			removeModel(discovered.id);
		} else {
			models = [
				...models,
				discovered.label
					? { id: discovered.id, label: discovered.label }
					: { id: discovered.id },
			];
		}
	}

	function addRecommendedModel(item: PresetRecommendedModel) {
		if (existingModelIds.has(item.id)) return;
		models = [
			...models,
			{
				id: item.id,
				...(item.label ? { label: item.label } : {}),
				...(item.thinkingMode && item.thinkingMode !== 'inherit'
					? { thinkingMode: item.thinkingMode }
					: {}),
				...(item.thinkingEffort && item.thinkingEffort !== 'inherit'
					? { thinkingEffort: item.thinkingEffort }
					: {}),
			},
		];
	}

	function removeModel(modelId: string) {
		models = models.filter((m) => m.id !== modelId);
		if (expandedModelId === modelId) expandedModelId = null;
		if (modelId in modelExtraBodyDrafts) {
			const { [modelId]: _removedDraft, ...restDrafts } = modelExtraBodyDrafts;
			modelExtraBodyDrafts = restDrafts;
		}
		if (modelId in modelTestResults) {
			const { [modelId]: _removedRes, ...restRes } = modelTestResults;
			modelTestResults = restRes;
		}
	}

	function moveModel(index: number, delta: -1 | 1) {
		const target = index + delta;
		if (target < 0 || target >= models.length) return;
		const next = [...models];
		const [item] = next.splice(index, 1);
		if (!item) return;
		next.splice(target, 0, item);
		models = next;
	}

	function updateModelThinking(modelId: string, mode: ModelThinkingMode) {
		models = models.map((m) =>
			m.id === modelId ? { ...m, thinkingMode: mode } : m,
		);
	}

	function updateModelEffort(modelId: string, effort: ModelThinkingEffort) {
		models = models.map((m) => {
			if (m.id !== modelId) return m;
			const effectiveMode = resolveEffectiveThinkingMode(
				{ thinkingMode },
				m,
			);
			const shouldAutoEnable =
				effectiveMode === 'off' &&
				effort !== 'inherit' &&
				effort !== 'default';
			return {
				...m,
				...(shouldAutoEnable ? { thinkingMode: 'on' as const } : {}),
				thinkingEffort: effort,
			};
		});
	}

	function updateModelLabel(modelId: string, label: string) {
		models = models.map((m) => (m.id === modelId ? { ...m, label } : m));
	}

	async function handleFetchModels() {
		if (fetchingModels) return;
		formError = null;
		fetchModelsError = null;
		const built = buildDraftCard();
		if (!built.ok) {
			formError = built.error;
			return;
		}
		fetchingModels = true;
		try {
			const res = await fetchProviderModels(built.card);
			if (res.error) {
				fetchModelsError = res.error.message;
			} else {
				discoveredModels = res.data;
				discoveredSearch = '';
				if (res.data.length === 0) {
					fetchModelsError =
						'Endpoint responded but returned 0 models. Add model IDs manually below.';
				}
			}
		} finally {
			fetchingModels = false;
		}
	}

	async function handleTestConnection(targetModelId?: string) {
		formError = null;
		if (!targetModelId && newModelId.trim()) {
			addManualModel();
		}
		const built = buildDraftCard();
		if (!built.ok) {
			formError = built.error;
			return;
		}
		if (targetModelId) {
			testingModelId = targetModelId;
			try {
				const res = await testProviderConnection(built.card, targetModelId);
				modelTestResults = { ...modelTestResults, [targetModelId]: res };
			} finally {
				testingModelId = null;
			}
			return;
		}

		testingConnection = true;
		connectionTestResult = null;
		try {
			connectionTestResult = await testProviderConnection(built.card);
		} finally {
			testingConnection = false;
		}
	}

	function handleSubmit(event: SubmitEvent) {
		event.preventDefault();
		formError = null;
		if (newModelId.trim()) {
			addManualModel();
		}
		const built = buildDraftCard();
		if (!built.ok) {
			formError = built.error;
			return;
		}
		onSave(built.card);
	}

	async function copyText(text: string) {
		await rpc.text.copyToClipboard.execute({ text });
	}
</script>

<Dialog.Root
	open
	onOpenChange={(open) => {
		if (!open) onClose();
	}}
>
	<Dialog.Content class="flex max-h-[88vh] flex-col overflow-hidden p-0 sm:max-w-2xl">
		<Dialog.Header class="border-b border-border px-6 py-4">
			<Dialog.Title>
				{isNew ? 'Add AI Provider Card' : 'Edit AI Provider Card'}
			</Dialog.Title>
			<Dialog.Description>
				Configure endpoint credentials and save multiple models on this provider card.
			</Dialog.Description>
		</Dialog.Header>

		<form
			id="provider-card-form"
			class="flex-1 space-y-6 overflow-y-auto px-6 py-5"
			onsubmit={handleSubmit}
		>
			<!-- Section 1: Connection -->
			<section class="space-y-4">
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field>
						<Field.Label for="provider-name">Card Name</Field.Label>
						<Input
							id="provider-name"
							bind:value={name}
							placeholder="e.g. DeepSeek Official / WorkBuddy Relay"
							autocomplete="off"
							autofocus={initialFocus === 'general'}
						/>
					</Field.Field>

					<Field.Field>
						<Field.Label for="provider-protocol">API Protocol</Field.Label>
						<Select.Root
							type="single"
							value={protocol}
							onValueChange={(v) => {
								if (
									v === 'openai-compatible' ||
									v === 'anthropic' ||
									v === 'google-gemini'
								) {
									protocol = v;
								}
							}}
						>
							<Select.Trigger id="provider-protocol" class="w-full">
								{PROTOCOL_OPTIONS.find((o) => o.value === protocol)?.label}
							</Select.Trigger>
							<Select.Content>
								{#each PROTOCOL_OPTIONS as opt (opt.value)}
									<Select.Item value={opt.value} label={opt.label} />
								{/each}
							</Select.Content>
						</Select.Root>
					</Field.Field>
				</div>

				<Field.Field>
					<Field.Label for="provider-base-url">Base URL</Field.Label>
					<Input
						id="provider-base-url"
						type="url"
						bind:value={baseUrl}
						placeholder="https://api.deepseek.com/v1"
						autocomplete="off"
					/>
					{#if resolvedEndpointPreview}
						<Field.Description>
							<span class="block text-xs">
								Resolved endpoint:
								<code
									data-no-translate
									class="ml-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] break-all text-foreground"
								>
									POST {resolvedEndpointPreview}
								</code>
							</span>
						</Field.Description>
					{:else}
						<Field.Description>
							Supports /v1, /v3, /v4 paths, or end with # to force an exact path without /v1.
						</Field.Description>
					{/if}
				</Field.Field>

				<Field.Field>
					<div class="flex items-center justify-between gap-2">
						<Field.Label for="provider-api-key">
							{isKeyOptional ? 'API Key (Optional)' : 'API Key'}
						</Field.Label>
						{#if preset?.keysUrl}
							<Link
								href={preset.keysUrl}
								target="_blank"
								rel="noopener noreferrer"
								class="text-xs"
							>
								Get API key
							</Link>
						{/if}
					</div>
					<div class="flex items-center gap-2">
						<Input
							id="provider-api-key"
							type={showApiKey ? 'text' : 'password'}
							bind:value={apiKey}
							placeholder={isKeyOptional
								? 'Leave empty if your local gateway requires no key'
								: 'sk-...'}
							autocomplete="off"
							class="font-mono text-xs"
						/>
						<Button
							type="button"
							variant="outline"
							size="icon"
							class="shrink-0"
							aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
							onclick={() => (showApiKey = !showApiKey)}
						>
							{#if showApiKey}
								<EyeOffIcon class="size-4" />
							{:else}
								<EyeIcon class="size-4" />
							{/if}
						</Button>
					</div>
					<Field.Description>
						Stored locally on this device only. Never written to transformation files.
					</Field.Description>
				</Field.Field>

				<Field.Field>
					<Field.Label for="provider-note">Note (Optional)</Field.Label>
					<Input
						id="provider-note"
						bind:value={note}
						placeholder="Optional note, e.g. purpose or account"
						autocomplete="off"
					/>
				</Field.Field>

				<!-- Collapsible Advanced Request Options -->
				<Collapsible.Root bind:open={advancedOpen}>
					<Collapsible.Trigger>
						{#snippet child({ props })}
							<button
								{...props}
								type="button"
								class="flex w-full items-center justify-between rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
							>
								<span class="inline-flex items-center gap-1.5">
									<SlidersHorizontalIcon class="size-3.5" />
									Advanced Options (Thinking & Level, Headers, Extra Body)
								</span>
								<ChevronDownIcon
									class={advancedOpen
										? 'size-4 rotate-180 transition-transform'
										: 'size-4 transition-transform'}
								/>
							</button>
						{/snippet}
					</Collapsible.Trigger>
					<Collapsible.Content class="mt-3 space-y-4 rounded-lg border border-border/70 p-4">
						<div class="grid gap-3 sm:grid-cols-2">
							<Field.Field>
								<Field.Label for="card-thinking-mode">
									Default Thinking Behavior
								</Field.Label>
								<Select.Root
									type="single"
									value={thinkingMode}
									onValueChange={(v) => {
										if (v === 'default' || v === 'on' || v === 'off') {
											thinkingMode = v;
										}
									}}
								>
									<Select.Trigger id="card-thinking-mode" class="w-full">
										{CARD_THINKING_MODE_OPTIONS.find(
											(o) => o.value === thinkingMode,
										)?.label}
									</Select.Trigger>
									<Select.Content>
										{#each CARD_THINKING_MODE_OPTIONS as opt (opt.value)}
											<Select.Item value={opt.value} label={opt.label} />
										{/each}
									</Select.Content>
								</Select.Root>
							</Field.Field>

							<Field.Field>
								<Field.Label for="card-thinking-effort">
									Default Thinking Level
								</Field.Label>
								<Select.Root
									type="single"
									disabled={thinkingMode === 'off'}
									value={thinkingEffort}
									onValueChange={(v) => {
										if (
											v === 'default' ||
											v === 'low' ||
											v === 'medium' ||
											v === 'high' ||
											v === 'xhigh'
										) {
											thinkingEffort = v;
										}
									}}
								>
									<Select.Trigger id="card-thinking-effort" class="w-full">
										{thinkingMode === 'off'
											? 'Disabled when thinking is off'
											: CARD_EFFORT_OPTIONS.find(
													(o) => o.value === thinkingEffort,
												)?.label}
									</Select.Trigger>
									<Select.Content>
										{#each CARD_EFFORT_OPTIONS as opt (opt.value)}
											<Select.Item value={opt.value} label={opt.label} />
										{/each}
									</Select.Content>
								</Select.Root>
							</Field.Field>

							{#if protocol === 'openai-compatible'}
								<Field.Field class="sm:col-span-2">
									<Field.Label for="card-thinking-strategy">
										Thinking Parameter Dialect
									</Field.Label>
									<Select.Root
										type="single"
										value={thinkingOffStrategy}
										onValueChange={(v) => {
											if (
												v === 'enable_thinking_false' ||
												v === 'thinking_type_disabled' ||
												v === 'reasoning_effort_none' ||
												v === 'reasoning_effort_low' ||
												v === 'chat_template_kwargs_false'
											) {
												thinkingOffStrategy = v;
											}
										}}
									>
										<Select.Trigger id="card-thinking-strategy" class="w-full">
											<span class="truncate">
												{STRATEGY_OPTIONS.find(
													(s) => s.value === thinkingOffStrategy,
												)?.label}
											</span>
										</Select.Trigger>
										<Select.Content>
											{#each STRATEGY_OPTIONS as opt (opt.value)}
												<Select.Item value={opt.value} label={opt.label} />
											{/each}
										</Select.Content>
									</Select.Root>
								</Field.Field>
							{/if}
						</div>

						{#if thinkingPatchPreview}
							<p class="text-xs text-muted-foreground">
								Injected into request body:
								<code
									data-no-translate
									class="ml-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
								>
									{thinkingPatchPreview}
								</code>
							</p>
						{:else if protocol === 'google-gemini'}
							<p class="text-xs text-muted-foreground">
								Note: Some Gemini Pro reasoning models reject thinkingBudget = 0.
							</p>
						{/if}

						<Field.Field>
							<Field.Label for="provider-timeout">Request Timeout (ms)</Field.Label>
							<Input
								id="provider-timeout"
								type="number"
								min="3000"
								max="60000"
								step="1000"
								bind:value={timeoutMs}
								class="max-w-[180px]"
							/>
							<Field.Description>
								Range: 3000–60000 ms (default 12000 ms).
							</Field.Description>
						</Field.Field>

						<!-- Custom Headers -->
						<div class="space-y-2">
							<div class="flex items-center justify-between">
								<span class="text-xs font-medium">Custom HTTP Headers</span>
								<Button
									type="button"
									size="sm"
									variant="outline"
									class="h-7 px-2 text-xs"
									onclick={() =>
										(headerRows = [...headerRows, { key: '', value: '' }])}
								>
									<PlusIcon class="size-3.5" />
									Add header
								</Button>
							</div>
							{#each headerRows as row, idx (idx)}
								<div class="flex items-center gap-2">
									<Input
										placeholder="Header-Name"
										bind:value={row.key}
										class="font-mono text-xs"
									/>
									<Input
										placeholder="Value"
										bind:value={row.value}
										class="font-mono text-xs"
									/>
									<Button
										type="button"
										size="icon"
										variant="ghost"
										class="size-8 shrink-0"
										aria-label="Remove header"
										onclick={() =>
											(headerRows = headerRows.filter((_, i) => i !== idx))}
									>
										<TrashIcon class="size-3.5" />
									</Button>
								</div>
							{:else}
								<p class="text-xs text-muted-foreground">
									No custom headers configured.
								</p>
							{/each}
						</div>

						<!-- Extra JSON Body -->
						<Field.Field>
							<Field.Label for="card-extra-body">
								Extra Request Body JSON (Optional)
							</Field.Label>
							<Textarea
								id="card-extra-body"
								bind:value={extraBodyText}
								rows={3}
								placeholder={'{"temperature": 0.2}'}
								class="font-mono text-xs"
							/>
							<Field.Description>
								Merged into every request for this card. Protected keys (model, messages, system, contents, stream) are blocked.
							</Field.Description>
						</Field.Field>
					</Collapsible.Content>
				</Collapsible.Root>
			</section>

			<Separator />

			<!-- Section 2: Multi-Model Management -->
			<section class="space-y-3">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h4 class="text-sm font-semibold">
							Saved Models
							<Badge variant="secondary" class="ml-1.5 font-mono text-[11px]">
								<span data-no-translate>{models.length}</span>
							</Badge>
						</h4>
						<p class="text-xs text-muted-foreground">
							Fetch available models from the endpoint or enter custom model IDs manually.
						</p>
					</div>

					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={fetchingModels || !baseUrl.trim()}
						onclick={handleFetchModels}
					>
						{#if fetchingModels}
							<Spinner class="size-3.5" />
						{:else}
							<RefreshCwIcon class="size-3.5" />
						{/if}
						Fetch models
					</Button>
				</div>

				{#if fetchModelsError}
					<p
						role="alert"
						class="text-xs text-destructive"
						data-no-translate={fetchModelsError ===
						'Endpoint responded but returned 0 models. Add model IDs manually below.'
							? undefined
							: ''}
					>
						{fetchModelsError}
					</p>
				{/if}

				<!-- Fetched Models Searchable Picker -->
				{#if discoveredModels && discoveredModels.length > 0}
					<div class="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
						<div class="flex items-center justify-between gap-2">
							<span class="text-xs font-medium">
								Discovered models ({discoveredModels.length})
							</span>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								class="h-6 px-2 text-xs"
								onclick={() => (discoveredModels = null)}
							>
								Close picker
							</Button>
						</div>
						<div class="relative">
							<SearchIcon
								class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
							/>
							<Input
								type="text"
								bind:value={discoveredSearch}
								placeholder="Filter fetched models..."
								class="h-8 pl-8 text-xs"
							/>
						</div>
						<div class="max-h-44 overflow-y-auto rounded-md border border-border/70 bg-background divide-y divide-border/50">
							{#each filteredDiscovered.slice(0, 120) as item (item.id)}
								{@const selected = existingModelIds.has(item.id)}
								<button
									type="button"
									onclick={() => toggleDiscoveredModel(item)}
									class="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/50"
								>
									<div class="min-w-0 flex-1">
										<span data-no-translate class="block truncate font-mono">
											{item.id}
										</span>
										{#if item.label && item.label !== item.id}
											<span
												data-no-translate
												class="block truncate text-[11px] text-muted-foreground"
											>
												{item.label}
											</span>
										{/if}
									</div>
									<span
										class={selected
											? 'inline-flex size-4 shrink-0 items-center justify-center rounded bg-primary text-primary-foreground'
											: 'inline-flex size-4 shrink-0 items-center justify-center rounded border border-border'}
									>
										{#if selected}
											<CheckIcon class="size-3" />
										{/if}
									</span>
								</button>
							{:else}
								<p class="p-3 text-center text-xs text-muted-foreground">
									No models match your filter.
								</p>
							{/each}
						</div>
					</div>
				{/if}

				<!-- Preset Quick-Add Recommendations (helpful when /models is unsupported) -->
				{#if missingRecommended.length > 0}
					<div class="flex flex-wrap items-center gap-1.5">
						<span class="text-xs text-muted-foreground">Quick add:</span>
						{#each missingRecommended as rec (rec.id)}
							<button
								type="button"
								onclick={() => addRecommendedModel(rec)}
								class="inline-flex items-center gap-1 rounded-md border border-dashed border-border px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
							>
								<PlusIcon class="size-3" />
								<span data-no-translate>{rec.id}</span>
							</button>
						{/each}
					</div>
				{/if}

				<!-- Manual Model Entry -->
				<div class="flex flex-col gap-2 sm:flex-row">
					<Input
						placeholder="Model ID (e.g. deepseek-chat, qwen3-32b)"
						bind:value={newModelId}
						autocomplete="off"
						autofocus={initialFocus === 'models'}
						class="flex-1 font-mono text-xs"
						onkeydown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								addManualModel();
							}
						}}
					/>
					<Input
						placeholder="Alias (optional)"
						bind:value={newModelLabel}
						autocomplete="off"
						class="sm:w-44 text-xs"
						onkeydown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								addManualModel();
							}
						}}
					/>
					<Button
						type="button"
						variant="secondary"
						disabled={!newModelId.trim()}
						onclick={addManualModel}
					>
						<PlusIcon class="size-4" />
						Add
					</Button>
				</div>

				<!-- Saved Models List -->
				{#if models.length > 0}
					<div class="divide-y divide-border rounded-lg border border-border">
						{#each models as model, index (model.id)}
							{@const mTest = modelTestResults[model.id]}
							{@const isExpanded = expandedModelId === model.id}
							{@const modelMode = model.thinkingMode ?? 'inherit'}
							{@const modelEffort = model.thinkingEffort ?? 'inherit'}
							{@const effectiveModelMode = resolveEffectiveThinkingMode(
								{ thinkingMode },
								model,
							)}
							{@const effectiveModelEffort = resolveEffectiveThinkingEffort(
								{ thinkingMode, thinkingEffort },
								model,
							)}
							{@const modelThinkingPreview = formatThinkingPatchPreview({
								protocol,
								strategy: thinkingOffStrategy,
								mode: effectiveModelMode,
								effort: effectiveModelEffort,
								modelId: model.id,
							})}
							<div class="p-2.5">
								<div class="flex flex-wrap items-center gap-2">
									<div class="flex shrink-0 items-center gap-0.5">
										<Button
											type="button"
											variant="ghost"
											size="icon"
											class="size-6"
											disabled={index === 0}
											aria-label="Move model up"
											onclick={() => moveModel(index, -1)}
										>
											<ArrowUpIcon class="size-3" />
										</Button>
										<Button
											type="button"
											variant="ghost"
											size="icon"
											class="size-6"
											disabled={index === models.length - 1}
											aria-label="Move model down"
											onclick={() => moveModel(index, 1)}
										>
											<ArrowDownIcon class="size-3" />
										</Button>
									</div>

									<div class="min-w-[140px] flex-1">
										<div class="flex flex-wrap items-center gap-1.5">
											<span
												data-no-translate
												class="truncate font-mono text-xs font-medium text-foreground"
											>
												{model.id}
											</span>
											{#if model.label && model.label !== model.id}
												<span
													data-no-translate
													class="truncate text-[11px] text-muted-foreground"
												>
													({model.label})
												</span>
											{/if}
											{#if mTest?.ok}
												<span
													data-no-translate
													class="font-mono text-[11px] text-success"
												>
													✓ {mTest.latencyMs}ms
												</span>
											{:else if mTest && !mTest.ok}
												<button
													type="button"
													title={mTest.error}
													onclick={() => copyText(mTest.rawError)}
													class="max-w-[180px] truncate text-[11px] text-destructive hover:underline"
												>
													<span data-no-translate>{mTest.rawError}</span>
												</button>
											{/if}
										</div>
									</div>

									<!-- Inline zero-JSON Thinking Mode + Thinking Level controls -->
									<div class="flex flex-wrap items-center gap-1.5">
										<Select.Root
											type="single"
											value={modelMode}
											onValueChange={(v) => {
												if (
													v === 'inherit' ||
													v === 'default' ||
													v === 'on' ||
													v === 'off'
												) {
													updateModelThinking(model.id, v);
												}
											}}
										>
											<Select.Trigger
												aria-label="Thinking mode"
												class="h-7 w-[104px] px-2 text-xs"
											>
												<span class="truncate">
													{MODEL_THINKING_MODE_OPTIONS.find(
														(o) => o.value === modelMode,
													)?.label}
												</span>
											</Select.Trigger>
											<Select.Content>
												{#each MODEL_THINKING_MODE_OPTIONS as opt (opt.value)}
													<Select.Item value={opt.value} label={opt.label} />
												{/each}
											</Select.Content>
										</Select.Root>

										<Select.Root
											type="single"
											disabled={effectiveModelMode === 'off'}
											value={modelEffort}
											onValueChange={(v) => {
												if (
													v === 'inherit' ||
													v === 'default' ||
													v === 'low' ||
													v === 'medium' ||
													v === 'high' ||
													v === 'xhigh'
												) {
													updateModelEffort(model.id, v);
												}
											}}
										>
											<Select.Trigger
												aria-label="Thinking level"
												class="h-7 w-[112px] px-2 text-xs"
											>
												{#if effectiveModelMode === 'off'}
													<span class="truncate text-muted-foreground">
														Thinking off
													</span>
												{:else if modelEffort === 'inherit' && thinkingEffort !== 'default'}
													<span class="truncate">
														{MODEL_EFFORT_OPTIONS.find(
															(o) => o.value === thinkingEffort,
														)?.shortLabel}
													</span>
												{:else}
													<span class="truncate">
														{MODEL_EFFORT_OPTIONS.find(
															(o) => o.value === modelEffort,
														)?.shortLabel}
													</span>
												{/if}
											</Select.Trigger>
											<Select.Content>
												{#each MODEL_EFFORT_OPTIONS as opt (opt.value)}
													<Select.Item value={opt.value} label={opt.label} />
												{/each}
											</Select.Content>
										</Select.Root>

										<Button
											type="button"
											size="sm"
											variant="ghost"
											class="h-7 px-2 text-xs text-muted-foreground"
											onclick={() =>
												(expandedModelId = isExpanded ? null : model.id)}
										>
											<SlidersHorizontalIcon class="size-3" />
											Options
										</Button>
										<Button
											type="button"
											size="icon"
											variant="ghost"
											class="size-7"
											disabled={testingModelId === model.id || !baseUrl.trim()}
											aria-label={`Test ${model.id}`}
											onclick={() => handleTestConnection(model.id)}
										>
											{#if testingModelId === model.id}
												<Spinner class="size-3.5" />
											{:else}
												<PlayIcon class="size-3.5" />
											{/if}
										</Button>
										<Button
											type="button"
											size="icon"
											variant="ghost"
											class="size-7 text-muted-foreground hover:text-destructive"
											aria-label={`Remove ${model.id}`}
											onclick={() => removeModel(model.id)}
										>
											<TrashIcon class="size-3.5" />
										</Button>
									</div>
								</div>

								{#if isExpanded}
									<div class="mt-2.5 grid gap-3 border-t border-border/60 pt-2.5 sm:grid-cols-2">
										<label class="grid gap-1 text-xs">
											<span class="text-muted-foreground">Display alias</span>
											<Input
												value={model.label ?? ''}
												oninput={(e) =>
													updateModelLabel(model.id, e.currentTarget.value)}
												placeholder="Optional display name"
												class="h-8 text-xs"
											/>
										</label>

										<div class="grid gap-1 text-xs">
											<span class="text-muted-foreground">
												Effective thinking payload
											</span>
											<div class="flex h-8 items-center rounded-md border border-border/70 bg-muted/40 px-2.5">
												{#if modelThinkingPreview}
													<code
														data-no-translate
														class="truncate font-mono text-[11px] text-foreground"
													>
														{modelThinkingPreview}
													</code>
												{:else}
													<span class="truncate text-muted-foreground">
														None (uses server default)
													</span>
												{/if}
											</div>
										</div>

										<label class="grid gap-1 text-xs sm:col-span-2">
											<span class="text-muted-foreground">
												Per-model extra body JSON (optional)
											</span>
											<Textarea
												value={modelExtraBodyDrafts[model.id] ?? ''}
												oninput={(e) => {
													modelExtraBodyDrafts = {
														...modelExtraBodyDrafts,
														[model.id]: e.currentTarget.value,
													};
												}}
												rows={2}
												placeholder={'{"temperature": 0.1}'}
												class="font-mono text-xs"
											/>
										</label>
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{:else}
					<div class="rounded-lg border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
						Add at least one model ID above or click "Fetch models" to load from the server.
					</div>
				{/if}
			</section>

			{#if formError}
				<p role="alert" class="text-xs font-medium text-destructive">
					{formError}
				</p>
			{/if}
		</form>

		<Dialog.Footer class="flex-wrap items-center justify-between gap-2 border-t border-border px-6 py-3.5 sm:justify-between">
			<div class="flex min-w-0 items-center gap-2">
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={testingConnection || !baseUrl.trim()}
					onclick={() => handleTestConnection()}
				>
					{#if testingConnection}
						<Spinner class="size-3.5" />
					{:else}
						<ZapIcon class="size-3.5" />
					{/if}
					Test connection
				</Button>

				{#if connectionTestResult}
					{#if connectionTestResult.ok}
						<span class="inline-flex items-center gap-1 font-mono text-xs text-success">
							<CheckIcon class="size-3.5" />
							{#if connectionTestResult.mode === 'models'}
								<span>{connectionTestResult.discoveredCount} models</span>
								<span data-no-translate>· {connectionTestResult.latencyMs}ms</span>
							{:else}
								<span data-no-translate>OK · {connectionTestResult.latencyMs}ms</span>
							{/if}
						</span>
					{:else}
						{@const failedTest = connectionTestResult}
						<div class="flex min-w-0 items-center gap-1.5 text-xs text-destructive">
							<span
								data-no-translate
								title={failedTest.error}
								class="max-w-[200px] truncate"
							>
								{failedTest.rawError}
							</span>
							<Button
								type="button"
								size="icon"
								variant="ghost"
								class="size-6 shrink-0"
								aria-label="Copy error"
								onclick={() => copyText(failedTest.rawError)}
							>
								<CopyIcon class="size-3" />
							</Button>
						</div>
					{/if}
				{/if}
			</div>

			<div class="flex items-center gap-2">
				<Button type="button" variant="outline" onclick={onClose}>
					Cancel
				</Button>
				<Button type="submit" form="provider-card-form">
					Save card
				</Button>
			</div>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
