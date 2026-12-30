<script lang="ts">
	import type { Snippet } from 'svelte';
	import { cn } from '@epicenter/ui/utils';

	let {
		title,
		description,
		htmlFor,
		control,
		extra,
		align = 'center',
		class: className,
	}: {
		title: string;
		description?: string;
		htmlFor?: string;
		control?: Snippet;
		extra?: Snippet;
		align?: 'center' | 'start';
		class?: string;
	} = $props();
</script>

<div
	class={cn(
		'flex flex-col gap-3 px-4 py-3 sm:flex-row sm:justify-between sm:gap-6',
		align === 'start' ? 'sm:items-start' : 'sm:items-center',
		className,
	)}
>
	<div class="min-w-0 flex-1 space-y-0.5">
		{#if htmlFor}
			<label
				for={htmlFor}
				class="block cursor-pointer text-[13px] font-medium leading-snug text-foreground"
			>
				{title}
			</label>
		{:else}
			<div class="text-[13px] font-medium leading-snug text-foreground">
				{title}
			</div>
		{/if}
		{#if description}
			<p class="text-xs leading-relaxed text-muted-foreground">
				{description}
			</p>
		{/if}
		{#if extra}
			<div class="pt-1">
				{@render extra()}
			</div>
		{/if}
	</div>

	{#if control}
		<div class="flex shrink-0 items-center gap-2">
			{@render control()}
		</div>
	{/if}
</div>
