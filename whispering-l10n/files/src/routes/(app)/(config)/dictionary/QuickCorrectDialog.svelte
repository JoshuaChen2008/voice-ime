<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import { Input } from '@epicenter/ui/input';
	import { Switch } from '@epicenter/ui/switch';
	import { rpc } from '$lib/query';
	import { extractEditPairs } from '$lib/services/isomorphic/dictionary/editDiff';
	import { classifyCorrectionPair } from '$lib/services/isomorphic/dictionary/phonetics';
	import { lastDictation } from '$lib/stores/last-dictation.svelte';

	let mode = $state<'text' | 'pair'>('text');
	let editedText = $state('');
	let pairWrong = $state('');
	let pairRight = $state('');
	let forceLearn = $state(false);
	let saving = $state(false);
	let feedback = $state('');
	let errorMsg = $state('');

	const snapshot = $derived(lastDictation.current);

	$effect(() => {
		if (lastDictation.quickCorrectOpen) {
			editedText = snapshot?.deliveredText ?? '';
			mode = snapshot?.deliveredText ? 'text' : 'pair';
			pairWrong = '';
			pairRight = '';
			forceLearn = false;
			feedback = '';
			errorMsg = '';
		}
	});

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
		if (!snapshot?.deliveredText || editedText === snapshot.deliveredText) {
			return [];
		}
		return extractEditPairs(snapshot.deliveredText, editedText).map((pair) => ({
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
		if (saving) return;
		saving = true;
		feedback = '';
		errorMsg = '';

		const result =
			mode === 'pair'
				? await rpc.dictionary.learnManualPair.execute({
						wrong: pairWrong.trim(),
						right: pairRight.trim(),
						force: forceLearn,
						targetApp: snapshot?.targetProcessName ?? 'quick-correct',
					})
				: await rpc.dictionary.observeUserEdit.execute({
						original: snapshot?.deliveredText ?? '',
						edited: editedText,
						targetApp: snapshot?.targetProcessName ?? 'quick-correct',
						appliedAutoRules: snapshot?.appliedAutoRules ?? [],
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
			<Dialog.Title>Quick-Correct Last Dictation</Dialog.Title>
			<Dialog.Description>
				Fix misheard terms manually for apps that do not expose editable text.
			</Dialog.Description>
		</Dialog.Header>

		<div class="flex gap-2">
			<Button
				size="sm"
				variant={mode === 'text' ? 'secondary' : 'ghost'}
				disabled={!snapshot?.deliveredText}
				onclick={() => (mode = 'text')}
			>
				Edit Last Text
			</Button>
			<Button
				size="sm"
				variant={mode === 'pair' ? 'secondary' : 'ghost'}
				onclick={() => (mode = 'pair')}
			>
				Direct Pair
			</Button>
		</div>

		<form class="space-y-4 text-sm" onsubmit={submit}>
			{#if mode === 'text'}
				{#if snapshot?.deliveredText}
					<label class="grid gap-1.5">
						<span>Correct the misheard word(s) and press Ctrl+Enter</span>
						<textarea
							data-no-translate
							rows="4"
							class="border-input bg-background min-h-24 w-full rounded-md border px-3 py-2 text-sm shadow-xs focus-visible:outline-none"
							bind:value={editedText}
							onkeydown={handleTextareaKeydown}
						></textarea>
					</label>
				{:else}
					<p class="text-muted-foreground">
						No recent dictation recorded in this session. Use Direct Pair to add
						a mishearing.
					</p>
				{/if}
			{:else}
				<div class="grid gap-3 sm:grid-cols-2">
					<label class="grid gap-1.5">
						<span>Misheard text</span>
						<Input
							required
							bind:value={pairWrong}
							placeholder="e.g. 威斯普林"
						/>
					</label>
					<label class="grid gap-1.5">
						<span>Correct spelling</span>
						<Input
							required
							bind:value={pairRight}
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
						(mode === 'text'
							? !snapshot?.deliveredText ||
								editedText === snapshot.deliveredText
							: !pairWrong.trim() || !pairRight.trim())}
				>
					Learn correction
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
