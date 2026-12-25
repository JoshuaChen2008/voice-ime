<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import * as Select from '@epicenter/ui/select';
	import { Switch } from '@epicenter/ui/switch';
	import { createQuery } from '@tanstack/svelte-query';
	import { onMount } from 'svelte';
	import { rpc } from '$lib/query';
	import { services } from '$lib/services';
	import { DEFAULT_TIER_TRANSFORMATION_IDS } from '$lib/services/isomorphic/context/app-classifier';
	import type { ContextCapabilities } from '$lib/services/isomorphic/context/service';
	import { DISABLED_TRANSFORMATION_SENTINEL } from '$lib/services/isomorphic/polish/router';
	import { settings } from '$lib/stores/settings.svelte';

	const isDesktop = Boolean(window.__TAURI_INTERNALS__);

	const transformationsQuery = createQuery(() => rpc.db.transformations.getAll.options);

	let capabilities = $state<ContextCapabilities | null>(null);

	onMount(() => {
		if (!isDesktop) return;
		void services.context.getCapabilities().then((caps) => {
			capabilities = caps;
		});
	});

	const routingModeOptions = [
		{ value: 'auto', label: 'Auto by active app' },
		{ value: 'manual', label: 'Always use selected transformation' },
	] as const;

	const punctuationStyleOptions = [
		{ value: 'auto', label: 'Auto (Casual in chat/code, Formal in docs)' },
		{ value: 'casual', label: 'Casual (no trailing period)' },
		{ value: 'formal', label: 'Formal (standard Chinese punctuation)' },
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
			description: 'WeChat / Weixin, QQ, Slack, Discord, DingTalk, Teams',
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
		if (value === DISABLED_TRANSFORMATION_SENTINEL) return 'Disabled (raw transcript)';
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
		return 'Auto (use default)';
	}
</script>

<svelte:head>
	<title>Context & Polish Settings - Whispering</title>
</svelte:head>

<Field.Set>
	<Field.Legend>Context & Polish</Field.Legend>
	<Field.Description>
		Adapt post-processing, punctuation, and hotword recall to your active Windows app.
	</Field.Description>
	<Field.Separator />
	<Field.Group>
		<Field.Set>
			<Field.Legend variant="label">App-Aware Routing & Adaptive Polish</Field.Legend>
			<Field.Description>
				Choose how transformations and punctuation adapt without extra cloud API calls.
			</Field.Description>
			<Field.Group>
				<Field.Field orientation="horizontal">
					<Field.Content>
						<Field.Label for="polish.adaptiveEnabled">
							Adaptive polish level
						</Field.Label>
						<Field.Description>
							Automatically pick light, medium, restructure, or inline replace directives per utterance.
						</Field.Description>
					</Field.Content>
					<Switch
						id="polish.adaptiveEnabled"
						bind:checked={
							() => settings.value['polish.adaptiveEnabled'],
							(v) => settings.updateKey('polish.adaptiveEnabled', v)
						}
					/>
				</Field.Field>

				{#if settings.value['polish.adaptiveEnabled']}
					<Field.Field orientation="horizontal">
						<Field.Content>
							<Field.Label for="polish.skipLlmForShortClean">
								Skip LLM for short clean utterances
							</Field.Label>
							<Field.Description>
								Deliver clean replies under 6 units immediately with zero latency when no hotword match is detected.
							</Field.Description>
						</Field.Content>
						<Switch
							id="polish.skipLlmForShortClean"
							bind:checked={
								() => settings.value['polish.skipLlmForShortClean'],
								(v) => settings.updateKey('polish.skipLlmForShortClean', v)
							}
						/>
					</Field.Field>
				{/if}

				<Field.Field>
					<Field.Label for="polish-punctuation-style">Punctuation style</Field.Label>
					<Select.Root
						type="single"
						value={settings.value['polish.punctuationStyle']}
						onValueChange={(value) => {
							const item = punctuationStyleOptions.find((o) => o.value === value);
							if (item) settings.updateKey('polish.punctuationStyle', item.value);
						}}
					>
						<Select.Trigger id="polish-punctuation-style" class="w-full">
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
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Field.Content>
						<Field.Label for="polish.casualHalfWidthPunctuation">
							Half-width punctuation in casual mode
						</Field.Label>
						<Field.Description>
							Convert mid-sentence Chinese commas and colons to lightweight half-width equivalents while preserving URLs, filenames, and version numbers.
						</Field.Description>
					</Field.Content>
					<Switch
						id="polish.casualHalfWidthPunctuation"
						bind:checked={
							() => settings.value['polish.casualHalfWidthPunctuation'],
							(v) => settings.updateKey('polish.casualHalfWidthPunctuation', v)
						}
					/>
				</Field.Field>

				<Field.Field>
					<Field.Label for="context-routing-mode">Transformation routing</Field.Label>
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
				</Field.Field>

				{#if settings.value['context.routing.mode'] === 'auto'}
					{#each tierConfigs as tier (tier.key)}
						<Field.Field>
							<Field.Label for={tier.key}>{tier.label}</Field.Label>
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
								<Select.Trigger id={tier.key} class="w-full">
									{formatTierSelectionLabel(tier.tier, settings.value[tier.key])}
								</Select.Trigger>
								<Select.Content>
									<Select.Item
										value={AUTO_OPTION_VALUE}
										label={formatTierSelectionLabel(tier.tier, null)}
									/>
									<Select.Item
										value={DISABLED_TRANSFORMATION_SENTINEL}
										label="Disabled (raw transcript)"
									/>
									{#each transformationsQuery.data ?? [] as t (t.id)}
										<Select.Item value={t.id} label={t.title || t.id} />
									{/each}
								</Select.Content>
							</Select.Root>
							<Field.Description>{tier.description}</Field.Description>
						</Field.Field>
					{/each}
				{/if}
			</Field.Group>
		</Field.Set>

		{#if isDesktop}
			<Field.Separator />

			<Field.Set>
				<Field.Legend variant="label">Windows Foreground Context & Privacy</Field.Legend>
				<Field.Description>
					Control what local context is read from the active window when you start dictating.
				</Field.Description>
				<Field.Group>
					<Field.Field orientation="horizontal">
						<Field.Content>
							<Field.Label for="context.captureForegroundApp">
								Detect active foreground app
							</Field.Label>
							<Field.Description>
								Zero-permission Win32 process detection (&lt;1 ms) used for app-aware routing.
							</Field.Description>
						</Field.Content>
						<Switch
							id="context.captureForegroundApp"
							bind:checked={
								() => settings.value['context.captureForegroundApp'],
								(v) => settings.updateKey('context.captureForegroundApp', v)
							}
						/>
					</Field.Field>

					<Field.Field orientation="horizontal">
						<Field.Content>
							<Field.Label for="context.persistMetadataInRecordings">
								Save app name in recording history
							</Field.Label>
							<Field.Description>
								Stores activeApp and appTier in recording frontmatter (never screen or caret text).
							</Field.Description>
						</Field.Content>
						<Switch
							id="context.persistMetadataInRecordings"
							bind:checked={
								() => settings.value['context.persistMetadataInRecordings'],
								(v) => settings.updateKey('context.persistMetadataInRecordings', v)
							}
						/>
					</Field.Field>

					<Field.Field orientation="horizontal">
						<Field.Content>
							<Field.Label for="context.persistWindowTitle">
								Save window title in recording history
							</Field.Label>
							<Field.Description>
								Opt-in. Automatically redacted for password managers and private browser windows.
							</Field.Description>
						</Field.Content>
						<Switch
							id="context.persistWindowTitle"
							bind:checked={
								() => settings.value['context.persistWindowTitle'],
								(v) => settings.updateKey('context.persistWindowTitle', v)
							}
						/>
					</Field.Field>

					<Field.Field orientation="horizontal">
						<Field.Content>
							<Field.Label for="context.uia.enabled">
								Read caret & selection context (UI Automation)
							</Field.Label>
							<Field.Description>
								Enables inline replacement around selected text; silently skips unsupported apps and password fields.
							</Field.Description>
						</Field.Content>
						<Switch
							id="context.uia.enabled"
							bind:checked={
								() => settings.value['context.uia.enabled'],
								(v) => settings.updateKey('context.uia.enabled', v)
							}
						/>
					</Field.Field>

					<Field.Field orientation="horizontal">
						<Field.Content>
							<Field.Label for="context.smartPunctuation.enabled">
								Smart boundary spacing & punctuation
							</Field.Label>
							<Field.Description>
								Adjusts leading/trailing spaces and duplicate punctuation when pasting into existing text.
							</Field.Description>
						</Field.Content>
						<Switch
							id="context.smartPunctuation.enabled"
							bind:checked={
								() => settings.value['context.smartPunctuation.enabled'],
								(v) => settings.updateKey('context.smartPunctuation.enabled', v)
							}
						/>
					</Field.Field>

					<Field.Field orientation="horizontal">
						<Field.Content>
							<Field.Label for="context.ocr.enabled">
								Active window OCR term recall (Windows OCR)
							</Field.Label>
							<Field.Description>
								Opt-in. Captures active window only in RAM, never saved to disk or sent as raw text to cloud. Extracts technical identifiers for local Qwen3-ASR and homophone hints.
								{#if capabilities}
									<span class="mt-1 block font-mono text-xs text-foreground" data-no-translate>
										{#if capabilities.ocr.available}
											Windows OCR Ready ({capabilities.ocr.preferredLanguage ?? 'default'})
										{:else}
											Windows OCR unavailable — install Chinese/English language pack in Windows Settings
										{/if}
									</span>
								{/if}
							</Field.Description>
						</Field.Content>
						<Switch
							id="context.ocr.enabled"
							bind:checked={
								() => settings.value['context.ocr.enabled'],
								(v) => settings.updateKey('context.ocr.enabled', v)
							}
						/>
					</Field.Field>

					<Field.Field>
						<Field.Label for="context-ocr-exclude">Excluded process names</Field.Label>
						<Input
							id="context-ocr-exclude"
							placeholder="e.g. mstsc.exe, MyBank.exe"
							autocomplete="off"
							bind:value={
								() => settings.value['context.ocr.excludeProcessNames'],
								(v) => settings.updateKey('context.ocr.excludeProcessNames', v)
							}
						/>
						<Field.Description>
							Comma-separated process names excluded from OCR, UIA, and window title capture (password managers are always excluded).
						</Field.Description>
					</Field.Field>
				</Field.Group>
			</Field.Set>
		{/if}
	</Field.Group>
</Field.Set>
