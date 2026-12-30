<script lang="ts">
	import type { Component, Snippet } from 'svelte';
	import { cn } from '@epicenter/ui/utils';

	let {
		title,
		description,
		icon,
		aside,
		children,
		class: className,
		bodyClass,
		divided = true,
	}: {
		title: string;
		description?: string;
		icon?: Component<{ class?: string }>;
		aside?: Snippet;
		children: Snippet;
		class?: string;
		bodyClass?: string;
		divided?: boolean;
	} = $props();
</script>

<section
	class={cn(
		'overflow-hidden rounded-2xl border border-border bg-card',
		className,
	)}
>
	<header
		class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--voice-surface-low)]/75 px-4 py-2.5"
	>
		<div class="flex min-w-0 items-center gap-2">
			{#if icon}
				{@const Icon = icon}
				<Icon class="size-4 shrink-0 text-[var(--voice-accent-ink)]" />
			{/if}
			<div class="min-w-0">
				<h3 class="text-[13px] font-semibold tracking-tight text-foreground">
					{title}
				</h3>
				{#if description}
					<p class="text-[11.5px] text-muted-foreground">
						{description}
					</p>
				{/if}
			</div>
		</div>
		{#if aside}
			<div class="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
				{@render aside()}
			</div>
		{/if}
	</header>

	<div class={cn(divided && 'divide-y divide-border/80', bodyClass)}>
		{@render children()}
	</div>
</section>
