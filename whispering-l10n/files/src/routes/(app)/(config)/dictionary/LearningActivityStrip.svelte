<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import { rpc } from '$lib/query';
	import type { LearningEvent } from '$lib/services/isomorphic/dictionary/schema';

	let {
		events = [],
		editableEntryIds,
		onEditEntry,
		onBlockEntry,
	}: {
		events?: LearningEvent[];
		editableEntryIds?: ReadonlySet<string>;
		onEditEntry?: (entryId: string) => void;
		onBlockEntry?: (entryId: string) => void;
	} = $props();

	let expanded = $state(false);
	let busyId = $state<string | null>(null);

	const recent = $derived([...events].reverse().slice(0, 10));

	function kindLabel(kind: LearningEvent['kind']): string {
		switch (kind) {
			case 'agent':
				return 'Agent';
			case 'rejection':
				return 'Rejected';
			case 'auto_apply_promoted':
				return 'Auto-apply';
			case 'manual_quick_correct':
				return 'Quick-correct';
			case 'user_edit':
			default:
				return 'Edit-learned';
		}
	}

	async function revert(ev: LearningEvent) {
		busyId = ev.id;
		const res = await rpc.dictionary.revertLearningEvent.execute(ev.id);
		busyId = null;
		if (res.error) {
			void rpc.notify.error.execute({
				title: 'Dictionary task failed',
				description: 'Could not update the dictionary.',
			});
		}
	}
</script>

{#if recent.length > 0}
	<section class="space-y-2 rounded-2xl border border-border bg-card px-4 py-3 text-xs">
		<div class="flex items-center justify-between gap-2">
			<div class="flex items-center gap-2">
				<strong>Recent learning activity</strong>
				<Badge variant="secondary">{recent.length}</Badge>
			</div>
			<Button
				size="sm"
				variant="ghost"
				onclick={() => (expanded = !expanded)}
			>
				{expanded ? 'Hide' : 'Show'}
			</Button>
		</div>

		{#if expanded}
			<ul class="divide-y text-xs">
				{#each recent as ev (ev.id)}
					<li class="flex flex-wrap items-center justify-between gap-2 py-2">
						<div class="flex flex-wrap items-center gap-1.5">
							<Badge variant={ev.kind === 'rejection' ? 'outline' : 'secondary'}>
								{kindLabel(ev.kind)}
							</Badge>
							<span
								data-no-translate
								class={ev.reverted ? 'text-muted-foreground line-through' : 'font-medium'}
							>
								{ev.wrong} → {ev.right}
							</span>
							{#if ev.detail}
								<span class="text-muted-foreground">· {ev.detail}</span>
							{/if}
							{#if ev.targetApp && ev.targetApp !== 'agent'}
								<span data-no-translate class="text-muted-foreground">
									({ev.targetApp})
								</span>
							{/if}
						</div>
						<div class="flex items-center gap-1">
							{#if !ev.reverted}
								{#if ev.entryId && onEditEntry && (!editableEntryIds || editableEntryIds.has(ev.entryId))}
									<Button
										size="sm"
										variant="ghost"
										onclick={() => ev.entryId && onEditEntry(ev.entryId)}
									>
										Edit
									</Button>
								{/if}
								<Button
									size="sm"
									variant="ghost"
									disabled={busyId === ev.id}
									onclick={() => revert(ev)}
								>
									Revert
								</Button>
								{#if ev.entryId && ev.kind !== 'rejection' && onBlockEntry && (!editableEntryIds || editableEntryIds.has(ev.entryId))}
									<Button
										size="sm"
										variant="ghost"
										onclick={() => ev.entryId && onBlockEntry(ev.entryId)}
									>
										Disable and block
									</Button>
								{/if}
							{:else}
								<span class="text-muted-foreground">Reverted</span>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/if}
