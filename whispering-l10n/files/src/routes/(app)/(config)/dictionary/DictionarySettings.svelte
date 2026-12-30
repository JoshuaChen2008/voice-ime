<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { Switch } from '@epicenter/ui/switch';
	import { onMount, untrack } from 'svelte';
	import { ProviderModelSelect } from '$lib/components/settings/providers';
	import { rpc } from '$lib/query';
	import {
		getLexiconHttpStatus,
		type LexiconHttpStatus,
	} from '$lib/services/desktop/lexicon-bridge';
	import {
		resolveDictionarySettings,
		type DictionaryStore,
	} from '$lib/services/isomorphic/dictionary/schema';
	import type { ModelRef } from '$lib/services/isomorphic/providers';
	import {
		ensureProvidersMigrated,
		providers,
	} from '$lib/stores/providers.svelte';

	let { store, close }: { store: DictionaryStore; close: () => void } =
		$props();
	let draft = $state(
		untrack(() => resolveDictionarySettings(store.settings)),
	);
	let draftExtractorModel = $state<ModelRef | null>(
		untrack(() => providers.value.activeExtractorModel),
	);
	let httpStatus = $state<LexiconHttpStatus | null>(null);
	let showSnippet = $state(false);
	let error = $state(false);

	const blockedPairs = $derived(store.blockedPairs ?? []);
	const curlSnippet = $derived.by(() => {
		const authHeader = draft.agentWritebackToken.trim()
			? ` -H "Authorization: Bearer ${draft.agentWritebackToken.trim()}"`
			: '';
		return `curl.exe --noproxy 127.0.0.1 -X POST http://127.0.0.1:${draft.agentWritebackPort}/v1/lexicon/learn -H "Content-Type: application/json"${authHeader} -d "{\\"wrong\\":\\"威斯普林\\",\\"right\\":\\"Whispering\\",\\"category\\":\\"product\\"}"`;
	});

	onMount(async () => {
		await ensureProvidersMigrated();
		draftExtractorModel = providers.value.activeExtractorModel;
		httpStatus = await getLexiconHttpStatus();
	});

	function generateToken() {
		const bytes = new Uint8Array(18);
		crypto.getRandomValues(bytes);
		draft.agentWritebackToken = Array.from(bytes, (b) =>
			b.toString(16).padStart(2, '0'),
		).join('');
	}

	async function copyText(text: string) {
		await rpc.text.copyToClipboard.execute({ text });
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		const port = Math.min(
			65535,
			Math.max(1024, Math.round(Number(draft.agentWritebackPort) || 8179)),
		);
		const result = await rpc.dictionary.updateSettings.execute({
			...draft,
			autoExtractBatchSize: Number(draft.autoExtractBatchSize),
			autoEnableConfidence: Number(draft.autoEnableConfidence),
			agentWritebackPort: port,
			agentWritebackToken: draft.agentWritebackToken.trim(),
		});
		error = !!result.error;
		if (!error) {
			providers.setActiveExtractorModel(draftExtractorModel);
			close();
		}
	}
</script>

<Dialog.Root
	open
	onOpenChange={(open) => {
		if (!open) close();
	}}
>
	<Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-xl">
		<Dialog.Header>
			<Dialog.Title>Dictionary settings</Dialog.Title>
			<Dialog.Description
				>Extraction sends transcript text and dictionary terms to your selected
				AI provider model.</Dialog.Description
			>
		</Dialog.Header>
		<form class="space-y-4 text-sm" onsubmit={save}>
			<label class="flex items-center justify-between gap-4"
				><span>Use enabled terms in transformations</span><Switch
					bind:checked={draft.autoInject}
				/></label
			>
			<label class="flex items-center justify-between gap-4"
				><span>Extract automatically after 30 seconds of inactivity</span
				><Switch bind:checked={draft.autoExtractEnabled} /></label
			>

			<section class="space-y-3 border-t pt-4">
				<h3 class="font-medium">Adaptive learning &amp; write-back</h3>
				<label class="flex items-center justify-between gap-4">
					<div class="space-y-0.5">
						<div>Learn automatically from post-paste edits</div>
						<p class="text-muted-foreground text-xs">
							Watches edits locally for up to 60s after verified paste. Skips
							password fields and unsupported apps.
						</p>
					</div>
					<Switch bind:checked={draft.autoLearnFromEdits} />
				</label>

				<label class="flex items-center justify-between gap-4">
					<div class="space-y-0.5">
						<div>Auto-apply high-confidence corrections</div>
						<p class="text-muted-foreground text-xs">
							Auto-replaces after 3 confirmed user edits (5 for 2-character
							Chinese) with 0 rejections.
						</p>
					</div>
					<Switch bind:checked={draft.autoApplyEnabled} />
				</label>

				<label class="flex items-center justify-between gap-4">
					<div class="space-y-0.5">
						<div class="flex items-center gap-2">
							<span>Allow local AI agents to add terms (loopback API)</span>
							{#if httpStatus}
								<Badge
									variant={httpStatus.state === 'listening'
										? 'secondary'
										: 'outline'}
								>
									{#if httpStatus.state === 'listening'}
										<span data-no-translate>127.0.0.1:{httpStatus.port}</span>
									{:else if httpStatus.state === 'error'}
										Error
									{:else}
										Stopped
									{/if}
								</Badge>
							{/if}
						</div>
						<p class="text-muted-foreground text-xs">
							Loopback-only HTTP API (127.0.0.1). Agent terms activate recall
							immediately but never auto-apply blindly.
						</p>
					</div>
					<Switch bind:checked={draft.agentWritebackEnabled} />
				</label>

				{#if httpStatus?.state === 'error' && httpStatus.lastError}
					<p class="text-destructive text-xs" role="alert">
						{httpStatus.lastError}
					</p>
				{/if}

				{#if draft.agentWritebackEnabled}
					<div class="bg-muted/30 space-y-3 rounded-md border p-3">
						<div class="grid gap-3 sm:grid-cols-2">
							<label class="grid gap-1.5">
								<span>Loopback port</span>
								<Input
									type="number"
									min="1024"
									max="65535"
									step="1"
									bind:value={draft.agentWritebackPort}
								/>
							</label>
							<label class="grid gap-1.5">
								<span>Optional Bearer token</span>
								<Input
									type="password"
									bind:value={draft.agentWritebackToken}
									placeholder="Leave empty for loopback-only"
								/>
							</label>
						</div>
						<div class="flex flex-wrap gap-2">
							<Button
								type="button"
								size="sm"
								variant="outline"
								onclick={generateToken}
							>
								Generate token
							</Button>
							{#if draft.agentWritebackToken.trim()}
								<Button
									type="button"
									size="sm"
									variant="outline"
									onclick={() => copyText(draft.agentWritebackToken.trim())}
								>
									Copy token
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onclick={() => (draft.agentWritebackToken = '')}
								>
									Clear
								</Button>
							{/if}
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onclick={() => (showSnippet = !showSnippet)}
							>
								{showSnippet ? 'Hide API example' : 'Show API example'}
							</Button>
						</div>
						{#if showSnippet}
							<div class="space-y-1.5">
								<pre
									data-no-translate
									class="bg-background overflow-x-auto rounded border p-2 text-xs">{curlSnippet}</pre>
								<Button
									type="button"
									size="sm"
									variant="outline"
									onclick={() => copyText(curlSnippet)}
								>
									Copy command
								</Button>
							</div>
						{/if}
					</div>
				{/if}
			</section>

			<div class="grid gap-3 border-t pt-4 sm:grid-cols-2">
				<label class="grid gap-1.5"
					><span>Minimum new recordings</span><Input
						type="number"
						required
						min="1"
						max="100"
						step="1"
						bind:value={draft.autoExtractBatchSize}
					/></label
				>
				<label class="grid gap-1.5"
					><span>Auto-enable confidence</span><Input
						type="number"
						required
						min="0.55"
						max="1"
						step="0.01"
						bind:value={draft.autoEnableConfidence}
					/></label
				>
			</div>
			<p class="text-muted-foreground">
				Terms below 0.55 are discarded. Other terms below the threshold start
				disabled.
			</p>
			<div class="grid gap-1.5">
				<div class="flex items-center justify-between gap-2">
					<span>Extractor model</span>
					<Link href="/settings/api-keys" class="text-xs">
						Manage API &amp; Models
					</Link>
				</div>
				<ProviderModelSelect
					cards={providers.value.cards}
					value={draftExtractorModel}
					allowNull
					nullLabel="Follow default polish model"
					onchange={(ref) => (draftExtractorModel = ref)}
				/>
			</div>
			<p class="text-muted-foreground">
				Uses the chosen provider card (or your global default polish model) for dictionary extraction.
			</p>
			<section class="space-y-2 border-t pt-4">
				<h3 class="font-medium">Blocklist</h3>
				{#each store.blocklist as term (term)}
					<div class="flex items-center justify-between gap-2">
						<span data-no-translate class="break-all">{term}</span>
						<Button
							size="sm"
							variant="outline"
							onclick={async () => {
								error = !!(await rpc.dictionary.unblockTerm.execute(term))
									.error;
							}}>Unblock</Button
						>
					</div>
				{:else}
					<p class="text-muted-foreground">No blocked terms.</p>
				{/each}
			</section>
			{#if blockedPairs.length > 0}
				<section class="space-y-2 border-t pt-4">
					<h3 class="font-medium">Blocked pairs</h3>
					{#each blockedPairs as pair (`${pair.wrong}->${pair.right}`)}
						<div class="flex items-center justify-between gap-2">
							<span data-no-translate class="break-all"
								>{pair.wrong} → {pair.right}</span
							>
							<Button
								size="sm"
								variant="outline"
								onclick={async () => {
									error = !!(await rpc.dictionary.unblockPair.execute(pair))
										.error;
								}}>Unblock</Button
							>
						</div>
					{/each}
				</section>
			{/if}
			{#if error}<p role="alert" class="text-destructive">
					Could not update the dictionary.
				</p>{/if}
			<Dialog.Footer>
				<Button variant="outline" onclick={close}>Cancel</Button>
				<Button type="submit">Save</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
