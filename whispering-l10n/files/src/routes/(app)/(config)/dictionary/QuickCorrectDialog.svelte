<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import { Input } from '@epicenter/ui/input';
	import { Spinner } from '@epicenter/ui/spinner';
	import { Switch } from '@epicenter/ui/switch';
	import { createQuery } from '@tanstack/svelte-query';
	import { rpc } from '$lib/query';
	import { extractEditPairs } from '$lib/services/isomorphic/dictionary/editDiff';
	import { classifyCorrectionPair } from '$lib/services/isomorphic/dictionary/phonetics';
	import {
		lastDictation,
		peekAppliedAutoRules,
		type QuickCorrectSource,
		type QuickCorrectTarget,
	} from '$lib/stores/last-dictation.svelte';

	let mode = $state<'text' | 'pair'>('text');
	let textSource = $state<QuickCorrectSource>('delivered');
	let committedTarget = $state<QuickCorrectTarget | null>(null);
	let committedHasExplicitTarget = $state(false);
	let editedText = $state('');
	let pairWrong = $state('');
	let pairRight = $state('');
	let forceLearn = $state(false);
	let saving = $state(false);
	let feedback = $state('');
	let errorMsg = $state('');

	let prevOpenSeq = -1;
	let hasUserInteracted = false;
	let initializedTargetKey: string | null = null;

	const needsFallback = $derived(
		lastDictation.quickCorrectOpen && !lastDictation.activeTarget,
	);

	const fallbackRecordingsQuery = createQuery(() => ({
		...rpc.db.recordings.getAll.options,
		enabled: needsFallback,
	}));

	const fallbackRecording = $derived.by(() => {
		if (!needsFallback) return null;
		const list = fallbackRecordingsQuery.data ?? [];
		return (
			list.find((r) => (r.transcribedText ?? '').trim().length > 0) ?? null
		);
	});

	const fallbackRunsQuery = createQuery(() => ({
		...rpc.db.runs.getByRecordingId(() => fallbackRecording?.id ?? '').options,
		enabled: needsFallback && Boolean(fallbackRecording?.id),
	}));

	const isHydratingFallback = $derived(
		needsFallback &&
			(fallbackRecordingsQuery.isPending ||
				(Boolean(fallbackRecording) && fallbackRunsQuery.isPending)),
	);

	const resolvedTarget = $derived.by<QuickCorrectTarget | null>(() => {
		if (lastDictation.activeTarget) return lastDictation.activeTarget;
		if (!fallbackRecording) return null;
		const rawText = fallbackRecording.transcribedText.trim();
		if (!rawText) return null;
		const completedRun = (fallbackRunsQuery.data ?? []).find(
			(run) => run.status === 'completed' && run.output.trim().length > 0,
		);
		const deliveredText =
			completedRun?.status === 'completed'
				? completedRun.output.trim()
				: rawText;
		return {
			rawText,
			deliveredText,
			targetProcessName: fallbackRecording.activeApp ?? null,
			recordingId: fallbackRecording.id,
			appliedAutoRules:
				completedRun?.status === 'completed'
					? peekAppliedAutoRules(fallbackRecording.id)
					: [],
			timestamp: Date.parse(fallbackRecording.timestamp) || Date.now(),
			preferredSource: completedRun ? 'delivered' : 'raw',
		};
	});

	const hasDistinctSources = $derived(
		Boolean(
			committedTarget &&
				committedTarget.rawText.trim() &&
				committedTarget.deliveredText.trim() &&
				committedTarget.rawText.trim() !==
					committedTarget.deliveredText.trim(),
		),
	);

	const baseText = $derived.by(() => {
		if (!committedTarget) return '';
		if (textSource === 'raw' && committedTarget.rawText.trim()) {
			return committedTarget.rawText;
		}
		return committedTarget.deliveredText || committedTarget.rawText;
	});

	$effect(() => {
		const isOpen = lastDictation.quickCorrectOpen;
		const currentOpenSeq = lastDictation.openSeq;
		if (!isOpen) {
			hasUserInteracted = false;
			initializedTargetKey = null;
			return;
		}

		if (currentOpenSeq !== prevOpenSeq) {
			prevOpenSeq = currentOpenSeq;
			hasUserInteracted = false;
			initializedTargetKey = null;
			committedTarget = null;
			committedHasExplicitTarget = lastDictation.hasExplicitTarget;
			mode = 'text';
			textSource = 'delivered';
			editedText = '';
			pairWrong = '';
			pairRight = '';
			forceLearn = false;
			feedback = '';
			errorMsg = '';
		}

		if (isHydratingFallback || hasUserInteracted) return;

		const targetKey = resolvedTarget
			? `${currentOpenSeq}:${resolvedTarget.recordingId ?? ''}:${resolvedTarget.timestamp}:${resolvedTarget.preferredSource ?? ''}:${resolvedTarget.deliveredText}:${resolvedTarget.rawText}`
			: `${currentOpenSeq}:none`;
		if (targetKey === initializedTargetKey) return;
		initializedTargetKey = targetKey;
		committedTarget = resolvedTarget;
		committedHasExplicitTarget = lastDictation.hasExplicitTarget;

		if (resolvedTarget) {
			const hasRaw = resolvedTarget.rawText.trim().length > 0;
			const hasDelivered = resolvedTarget.deliveredText.trim().length > 0;
			const initialSource: QuickCorrectSource =
				resolvedTarget.preferredSource === 'raw' && hasRaw
					? 'raw'
					: hasDelivered
						? 'delivered'
						: 'raw';
			textSource = initialSource;
			editedText =
				initialSource === 'raw'
					? resolvedTarget.rawText
					: resolvedTarget.deliveredText;
			mode = editedText.trim() ? 'text' : 'pair';
		} else {
			textSource = 'delivered';
			editedText = '';
			mode = 'pair';
		}
	});

	function selectTextSource(next: QuickCorrectSource) {
		if (!committedTarget || textSource === next) return;
		hasUserInteracted = true;
		textSource = next;
		editedText =
			next === 'raw'
				? committedTarget.rawText
				: committedTarget.deliveredText;
		errorMsg = '';
		feedback = '';
	}

	const previewPairs = $derived.by(() => {
		if (mode === 'pair') {
			if (!pairWrong.trim() || !pairRight.trim()) return [];
			return [
				{
					wrong: pairWrong.trim(),
					right: pairRight.trim(),
					verdict: classifyCorrectionPair(
						pairWrong.trim(),
						pairRight.trim(),
						'explicit',
						forceLearn,
					),
				},
			];
		}
		if (!baseText || editedText === baseText) {
			return [];
		}
		return extractEditPairs(baseText, editedText).map((pair) => ({
			...pair,
			verdict: classifyCorrectionPair(
				pair.wrong,
				pair.right,
				'explicit',
				forceLearn,
			),
		}));
	});

	async function copyEdited() {
		const textToCopy =
			mode === 'text' ? editedText.trim() : pairRight.trim();
		if (!textToCopy) return;
		await rpc.text.copyToClipboard.execute({ text: textToCopy });
		feedback = 'Copied corrected text to clipboard.';
	}

	async function submit(event?: Event) {
		event?.preventDefault();
		if (saving || isHydratingFallback) return;
		if (
			mode === 'text'
				? !baseText || editedText === baseText
				: !pairWrong.trim() || !pairRight.trim()
		) {
			return;
		}
		saving = true;
		feedback = '';
		errorMsg = '';

		const result =
			mode === 'pair'
				? await rpc.dictionary.learnManualPair.execute({
						wrong: pairWrong.trim(),
						right: pairRight.trim(),
						force: forceLearn,
						targetApp: committedTarget?.targetProcessName ?? 'quick-correct',
					})
				: await rpc.dictionary.observeUserEdit.execute({
						original: baseText,
						edited: editedText,
						targetApp: committedTarget?.targetProcessName ?? 'quick-correct',
						appliedAutoRules:
							textSource === 'delivered'
								? (committedTarget?.appliedAutoRules ?? [])
								: [],
						mode: 'explicit',
						force: forceLearn,
						kind: 'manual_quick_correct',
					});

		saving = false;
		if (result.error) {
			errorMsg = result.error.message;
			return;
		}
		const { pairs, learnedCount, rejectionCount } = result.data;
		if (learnedCount === 0 && rejectionCount === 0) {
			const skippedReason = pairs.find((p) => p.action === 'skipped')?.reason;
			errorMsg =
				skippedReason === 'not_sound_alike'
					? 'Change did not look like a sound-alike ASR error. Enable force learn if intentional.'
					: skippedReason === 'blocked' || skippedReason === 'disabled_by_owner'
						? 'This term is blocked or disabled by owner.'
						: 'No word-level correction detected.';
			return;
		}

		const summaryParts = pairs
			.filter((p) => p.action !== 'skipped')
			.map((p) =>
				p.action === 'rejected_reverse'
					? `Rejected ${p.wrong} → ${p.right}`
					: `${p.wrong} → ${p.right} (${p.userVotes ?? 1}/${p.autoApplyThreshold ?? 3})`,
			);
		feedback = summaryParts.join(' · ');
		void rpc.notify.success.execute({
			title: 'Dictionary updated',
			description: feedback,
			forceToast: true,
		});
		lastDictation.closeQuickCorrect();
	}

	function handleTextareaKeydown(e: KeyboardEvent) {
		if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
			e.preventDefault();
			void submit();
		}
	}
</script>

<Dialog.Root
	open={lastDictation.quickCorrectOpen}
	onOpenChange={(open) => {
		lastDictation.quickCorrectOpen = open;
	}}
>
	<Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>
				{committedHasExplicitTarget
					? 'Quick-Correct Dictation'
					: 'Quick-Correct Last Dictation'}
			</Dialog.Title>
			<Dialog.Description>
				Fix misheard terms manually for apps that do not expose editable text.
			</Dialog.Description>
		</Dialog.Header>

		<div class="flex flex-wrap items-center justify-between gap-2">
			<div class="flex gap-2">
				<Button
					size="sm"
					variant={mode === 'text' ? 'secondary' : 'ghost'}
					disabled={!baseText && !isHydratingFallback}
					onclick={() => {
						hasUserInteracted = true;
						mode = 'text';
					}}
				>
					{committedHasExplicitTarget ? 'Edit Text' : 'Edit Last Text'}
				</Button>
				<Button
					size="sm"
					variant={mode === 'pair' ? 'secondary' : 'ghost'}
					onclick={() => {
						hasUserInteracted = true;
						mode = 'pair';
					}}
				>
					Direct Pair
				</Button>
			</div>

			{#if mode === 'text' && hasDistinctSources}
				<div
					class="inline-flex items-center gap-0.5 rounded-full border border-border bg-muted/40 p-0.5"
					role="group"
					aria-label="Source text"
				>
					<button
						type="button"
						aria-pressed={textSource === 'delivered'}
						onclick={() => selectTextSource('delivered')}
						class={textSource === 'delivered'
							? 'rounded-full bg-background px-2.5 py-0.5 text-xs font-medium text-foreground shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
							: 'rounded-full px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'}
					>
						Transformed
					</button>
					<button
						type="button"
						aria-pressed={textSource === 'raw'}
						onclick={() => selectTextSource('raw')}
						class={textSource === 'raw'
							? 'rounded-full bg-background px-2.5 py-0.5 text-xs font-medium text-foreground shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
							: 'rounded-full px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'}
					>
						Raw Transcript
					</button>
				</div>
			{/if}
		</div>

		<form class="space-y-4 text-sm" onsubmit={submit}>
			{#if mode === 'text'}
				{#if isHydratingFallback}
					<div class="flex items-center gap-2 py-4 text-xs text-muted-foreground">
						<Spinner class="size-3.5" />
						<span>Loading recent dictation...</span>
					</div>
				{:else if baseText}
					<label class="grid gap-1.5">
						<span>Correct the misheard word(s) and press Ctrl+Enter</span>
						<textarea
							data-no-translate
							rows="4"
							class="border-input bg-background min-h-24 w-full rounded-md border px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							bind:value={editedText}
							oninput={() => (hasUserInteracted = true)}
							onkeydown={handleTextareaKeydown}
						></textarea>
					</label>
				{:else}
					<p class="text-muted-foreground">
						No dictation history found yet. Use Direct Pair to add a mishearing.
					</p>
				{/if}
			{:else}
				<div class="grid gap-3 sm:grid-cols-2">
					<label class="grid gap-1.5">
						<span>Misheard text</span>
						<Input
							required
							bind:value={pairWrong}
							oninput={() => (hasUserInteracted = true)}
							placeholder="e.g. 威斯普林"
						/>
					</label>
					<label class="grid gap-1.5">
						<span>Correct spelling</span>
						<Input
							required
							bind:value={pairRight}
							oninput={() => (hasUserInteracted = true)}
							placeholder="e.g. Whispering"
						/>
					</label>
				</div>
			{/if}

			{#if previewPairs.length > 0}
				<div class="bg-muted/40 space-y-1.5 rounded-md border p-2.5 text-xs">
					<div class="font-medium">Detected changes</div>
					<div class="flex flex-wrap gap-1.5">
						{#each previewPairs as item}
							<Badge
								data-no-translate
								variant={item.verdict.accepted ? 'secondary' : 'outline'}
							>
								{item.wrong} → {item.right}
								{#if !item.verdict.accepted}
									({item.verdict.reason})
								{/if}
							</Badge>
						{/each}
					</div>
				</div>
			{/if}

			<label class="flex items-center justify-between gap-4">
				<span>Learn even if pronunciation differs</span>
				<Switch bind:checked={forceLearn} />
			</label>

			{#if errorMsg}
				<p role="alert" class="text-destructive text-xs">{errorMsg}</p>
			{/if}
			{#if feedback}
				<p role="status" class="text-xs">{feedback}</p>
			{/if}

			<Dialog.Footer>
				{#if mode === 'text' && editedText.trim()}
					<Button type="button" variant="outline" onclick={copyEdited}>
						Copy corrected text
					</Button>
				{/if}
				<Button
					type="button"
					variant="outline"
					onclick={() => lastDictation.closeQuickCorrect()}
				>
					Cancel
				</Button>
				<Button
					type="submit"
					disabled={saving ||
						isHydratingFallback ||
						(mode === 'text'
							? !baseText || editedText === baseText
							: !pairWrong.trim() || !pairRight.trim())}
				>
					Learn correction
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
