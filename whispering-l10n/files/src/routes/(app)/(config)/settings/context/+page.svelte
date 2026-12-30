<script lang="ts">
	import SettingsRow from '$lib/components/settings/SettingsRow.svelte';
	import SettingsSection from '$lib/components/settings/SettingsSection.svelte';
	import { Input } from '@epicenter/ui/input';
	import * as Select from '@epicenter/ui/select';
	import { Switch } from '@epicenter/ui/switch';
	import ShieldIcon from '@lucide/svelte/icons/shield';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import { createQuery } from '@tanstack/svelte-query';
	import { onMount } from 'svelte';
	import { rpc } from '$lib/query';
	import { services } from '$lib/services';
	import { DEFAULT_TIER_TRANSFORMATION_IDS } from '$lib/services/isomorphic/context/app-classifier';
	import type { ContextCapabilities } from '$lib/services/isomorphic/context/service';
	import { DISABLED_TRANSFORMATION_SENTINEL } from '$lib/services/isomorphic/polish/router';
	import { settings } from '$lib/stores/settings.svelte';

	const isDesktop = Boolean(window.__TAURI_INTERNALS__);

	const transformationsQuery = createQuery(
		() => rpc.db.transformations.getAll.options,
	);

	let capabilities = $state<ContextCapabilities | null>(null);

	onMount(() => {
		if (!isDesktop) return;
		void services.context.getCapabilities().then((caps) => {
			capabilities = caps;
		});
	});

	const routingModeOptions = [
		{ value: 'auto', label: 'Auto by active app' },
		{ value: 'manual', label: 'Always use default mode' },
	] as const;

	const punctuationStyleOptions = [
		{ value: 'auto', label: 'Auto · No trailing period in chat, standard in docs' },
		{ value: 'casual', label: 'Chat style · No trailing period' },
		{ value: 'formal', label: 'Formal style · Standard punctuation' },
	] as const;

	const tierConfigs = [
		{
			key: 'context.routing.coding_terminal' as const,
			tier: 'coding_terminal' as const,
			label: 'Coding & Terminal',
			description: 'VS Code, Cursor, Windows Terminal, PowerShell, JetBrains IDEs',
		},
		{
			key: 'context.routing.agent_chat' as const,
			tier: 'agent_chat' as const,
			label: 'AI & Agent Chat',
			description: 'Feishu, Telegram, ChatGPT, DeepSeek / Claude web tabs',
		},
		{
			key: 'context.routing.chat_social' as const,
			tier: 'chat_social' as const,
			label: 'Social & Messaging',
			description: 'WeChat, QQ, Slack, Discord, DingTalk, Teams',
		},
		{
			key: 'context.routing.note_writing' as const,
			tier: 'note_writing' as const,
			label: 'Notes & Writing',
			description: 'Obsidian, Notion, Word, WPS, Outlook, Notepad, Google Docs',
		},
		{
			key: 'context.routing.browser_general' as const,
			tier: 'browser_general' as const,
			label: 'General Browser',
			description: 'Edge, Chrome, Firefox tabs not matched above',
		},
	];

	const AUTO_OPTION_VALUE = '__auto__';

	function formatTierSelectionLabel(
		tier: (typeof tierConfigs)[number]['tier'],
		value: string | null,
	): string {
		if (value === DISABLED_TRANSFORMATION_SENTINEL)
			return 'No polish (raw transcript)';
		if (value) {
			const matched = transformationsQuery.data?.find((t) => t.id === value);
			if (matched) return matched.title || matched.id;
		}
		const presetId = DEFAULT_TIER_TRANSFORMATION_IDS[tier];
		const preset = presetId
			? transformationsQuery.data?.find((t) => t.id === presetId)
			: null;
		if (preset) {
			return `Auto (${preset.title || preset.id})`;
		}
		return 'Follow default mode';
	}
</script>

<svelte:head>
	<title>Context & Privacy - voice-ime</title>
</svelte:head>

<div class="space-y-5">
	<div class="space-y-0.5">
		<h3 class="text-lg font-semibold tracking-tight text-foreground">
			Context & Privacy
		</h3>
		<p class="text-xs text-muted-foreground">
			Adjust polishing and punctuation based on the active app, and control what window info can be read.
		</p>
	</div>

	<!-- Card 1: Scene Switching & Punctuation -->
	<SettingsSection title="Scene Switching & Punctuation" icon={SparklesIcon}>
		<SettingsRow
			title="Switch polish mode by app"
			description="Automatically switch to the matching polish mode when typing in chat, editor, or document apps."
			htmlFor="context-routing-mode"
		>
			{#snippet control()}
				<div class="w-full sm:w-52">
					<Select.Root
						type="single"
						value={settings.value['context.routing.mode']}
						onValueChange={(value) => {
							const item = routingModeOptions.find((o) => o.value === value);
							if (item) settings.updateKey('context.routing.mode', item.value);
						}}
					>
						<Select.Trigger id="context-routing-mode" class="w-full">
							{routingModeOptions.find(
								(o) => o.value === settings.value['context.routing.mode'],
							)?.label}
						</Select.Trigger>
						<Select.Content>
							{#each routingModeOptions as option (option.value)}
								<Select.Item value={option.value} label={option.label} />
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
			{/snippet}
		</SettingsRow>

		{#if settings.value['context.routing.mode'] === 'auto'}
			<div class="bg-[var(--voice-surface-low)]/55 px-4 py-3.5">
				<div class="grid gap-3 sm:grid-cols-2">
					{#each tierConfigs as tier (tier.key)}
						<div class="space-y-1">
							<label
								for={tier.key}
								class="block text-xs font-medium text-foreground"
							>
								{tier.label}
							</label>
							<Select.Root
								type="single"
								value={settings.value[tier.key] ?? AUTO_OPTION_VALUE}
								onValueChange={(value) => {
									settings.updateKey(
										tier.key,
										value === AUTO_OPTION_VALUE ? null : value,
									);
								}}
							>
								<Select.Trigger id={tier.key} class="h-8 w-full bg-background text-xs">
									{formatTierSelectionLabel(tier.tier, settings.value[tier.key])}
								</Select.Trigger>
								<Select.Content>
									<Select.Item
										value={AUTO_OPTION_VALUE}
										label={formatTierSelectionLabel(tier.tier, null)}
									/>
									<Select.Item
										value={DISABLED_TRANSFORMATION_SENTINEL}
										label="No polish (raw transcript)"
									/>
									{#each transformationsQuery.data ?? [] as t (t.id)}
										<Select.Item value={t.id} label={t.title || t.id} />
									{/each}
								</Select.Content>
							</Select.Root>
							<p class="text-[11px] text-muted-foreground">
								{tier.description}
							</p>
						</div>
					{/each}
				</div>
			</div>
		{/if}

		<SettingsRow
			title="Adjust rewrite depth automatically"
			description="Apply light fixes for short sentences, and tidy sentence structure for longer spoken paragraphs."
			htmlFor="polish.adaptiveEnabled"
		>
			{#snippet control()}
				<Switch
					id="polish.adaptiveEnabled"
					bind:checked={
						() => settings.value['polish.adaptiveEnabled'],
						(v) => settings.updateKey('polish.adaptiveEnabled', v)
					}
				/>
			{/snippet}
		</SettingsRow>

		{#if settings.value['polish.adaptiveEnabled']}
			<SettingsRow
				title="Skip LLM for short replies"
				description="Output brief everyday replies without special terms directly to avoid waiting."
				htmlFor="polish.skipLlmForShortClean"
			>
				{#snippet control()}
					<Switch
						id="polish.skipLlmForShortClean"
						bind:checked={
							() => settings.value['polish.skipLlmForShortClean'],
							(v) => settings.updateKey('polish.skipLlmForShortClean', v)
						}
					/>
				{/snippet}
			</SettingsRow>
		{/if}

		<SettingsRow
			title="Speculative polish during pauses"
			description="Pre-run cloud polish during natural speech pauses to reduce wait time after release; paused segments already sent before cancellation may still consume an API request."
			htmlFor="polish.speculativeEnabled"
		>
			{#snippet control()}
				<Switch
					id="polish.speculativeEnabled"
					bind:checked={
						() => settings.value['polish.speculativeEnabled'],
						(v) => settings.updateKey('polish.speculativeEnabled', v)
					}
				/>
			{/snippet}
		</SettingsRow>

		<SettingsRow
			title="Punctuation style"
			description="Control trailing periods and punctuation habits between casual chat and formal writing."
			htmlFor="polish-punctuation-style"
		>
			{#snippet control()}
				<div class="w-full sm:w-72">
					<Select.Root
						type="single"
						value={settings.value['polish.punctuationStyle']}
						onValueChange={(value) => {
							const item = punctuationStyleOptions.find(
								(o) => o.value === value,
							);
							if (item)
								settings.updateKey('polish.punctuationStyle', item.value);
						}}
					>
						<Select.Trigger id="polish-punctuation-style" class="w-full truncate">
							{punctuationStyleOptions.find(
								(o) => o.value === settings.value['polish.punctuationStyle'],
							)?.label}
						</Select.Trigger>
						<Select.Content>
							{#each punctuationStyleOptions as option (option.value)}
								<Select.Item value={option.value} label={option.label} />
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
			{/snippet}
		</SettingsRow>

		<SettingsRow
			title="Use half-width punctuation in chat style"
			description="Replace mid-sentence commas and colons with half-width characters without touching URLs or filenames."
			htmlFor="polish.casualHalfWidthPunctuation"
		>
			{#snippet control()}
				<Switch
					id="polish.casualHalfWidthPunctuation"
					bind:checked={
						() => settings.value['polish.casualHalfWidthPunctuation'],
						(v) =>
							settings.updateKey('polish.casualHalfWidthPunctuation', v)
					}
				/>
			{/snippet}
		</SettingsRow>
	</SettingsSection>

	<!-- Card 2: Window Info & Privacy -->
	{#if isDesktop}
		<SettingsSection
			title="Window Info & Privacy"
			description="Read locally only when you press the recording shortcut, and can be disabled anytime."
			icon={ShieldIcon}
		>
			<SettingsRow
				title="Detect active app"
				description="Read the active window's app name to switch polish mode and punctuation automatically."
				htmlFor="context.captureForegroundApp"
			>
				{#snippet control()}
					<Switch
						id="context.captureForegroundApp"
						bind:checked={
							() => settings.value['context.captureForegroundApp'],
							(v) => settings.updateKey('context.captureForegroundApp', v)
						}
					/>
				{/snippet}
			</SettingsRow>

			<SettingsRow
				title="Save app name in history"
				description="Store the app name with each recording so you can review dictations by context."
				htmlFor="context.persistMetadataInRecordings"
			>
				{#snippet control()}
					<Switch
						id="context.persistMetadataInRecordings"
						bind:checked={
							() => settings.value['context.persistMetadataInRecordings'],
							(v) =>
								settings.updateKey('context.persistMetadataInRecordings', v)
						}
					/>
				{/snippet}
			</SettingsRow>

			<SettingsRow
				title="Save window title in history"
				description="Off by default. Password managers and private browser windows are always skipped."
				htmlFor="context.persistWindowTitle"
			>
				{#snippet control()}
					<Switch
						id="context.persistWindowTitle"
						bind:checked={
							() => settings.value['context.persistWindowTitle'],
							(v) => settings.updateKey('context.persistWindowTitle', v)
						}
					/>
				{/snippet}
			</SettingsRow>

			<SettingsRow
				title="Read cursor and selected text"
				description="Select text and speak to rewrite it in place; password fields are skipped automatically."
				htmlFor="context.uia.enabled"
			>
				{#snippet control()}
					<Switch
						id="context.uia.enabled"
						bind:checked={
							() => settings.value['context.uia.enabled'],
							(v) => settings.updateKey('context.uia.enabled', v)
						}
					/>
				{/snippet}
			</SettingsRow>

			<SettingsRow
				title="Fix spacing and punctuation at cursor"
				description="Balance spacing between languages and remove duplicate punctuation when inserting mid-text."
				htmlFor="context.smartPunctuation.enabled"
			>
				{#snippet control()}
					<Switch
						id="context.smartPunctuation.enabled"
						bind:checked={
							() => settings.value['context.smartPunctuation.enabled'],
							(v) =>
								settings.updateKey('context.smartPunctuation.enabled', v)
						}
					/>
				{/snippet}
			</SettingsRow>

			<SettingsRow
				title="Read on-screen terms to improve spelling"
				description="Extract specialized terms from the active window in memory only; screenshots are never saved or uploaded."
				htmlFor="context.ocr.enabled"
			>
				{#snippet extra()}
					{#if capabilities}
						<span class="inline-block text-[11px] text-muted-foreground">
							{#if capabilities.ocr.available}
								<span>Windows OCR ready</span>
								<span data-no-translate class="font-mono">
									({capabilities.ocr.preferredLanguage ?? 'default'})
								</span>
							{:else}
								Windows OCR unavailable — install a Chinese/English language pack in Windows Settings
							{/if}
						</span>
					{/if}
				{/snippet}
				{#snippet control()}
					<Switch
						id="context.ocr.enabled"
						bind:checked={
							() => settings.value['context.ocr.enabled'],
							(v) => settings.updateKey('context.ocr.enabled', v)
						}
					/>
				{/snippet}
			</SettingsRow>

			<SettingsRow
				title="Excluded apps"
				description="Skip reading selected text, screen terms, and window titles whenever these apps are active."
				htmlFor="context-ocr-exclude"
				align="start"
			>
				{#snippet control()}
					<div class="w-full space-y-1 sm:w-64">
						<Input
							id="context-ocr-exclude"
							placeholder="keepass.exe, wechat.exe"
							autocomplete="off"
							class="font-mono text-xs"
							bind:value={
								() => settings.value['context.ocr.excludeProcessNames'],
								(v) =>
									settings.updateKey('context.ocr.excludeProcessNames', v)
							}
						/>
						<p class="text-[11px] text-muted-foreground">
							Password managers and private windows are always excluded.
						</p>
					</div>
				{/snippet}
			</SettingsRow>
		</SettingsSection>
	{/if}
</div>
