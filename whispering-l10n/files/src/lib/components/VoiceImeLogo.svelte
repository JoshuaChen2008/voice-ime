<script lang="ts">
	import type { ModelLedStatus } from '$lib/services/isomorphic/transcription-profiles';
	import { cn } from '@epicenter/ui/utils';

	let {
		status = 'ready',
		class: className = 'size-7',
	}: {
		status?: ModelLedStatus;
		class?: string;
	} = $props();

	const ledFill = $derived(status === 'ready' ? '#16A34A' : '#DF431B');
	const ledHalo = $derived(
		status === 'ready' ? 'rgba(22, 163, 74, 0.28)' : 'rgba(223, 67, 27, 0.26)',
	);
</script>

<svg
	viewBox="0 0 512 512"
	class={cn('shrink-0', className)}
	fill="none"
	aria-hidden="true"
>
	<path
		d="M 156 32 L 356 32 C 434 32 480 78 480 156 L 480 356 C 480 434 434 480 356 480 L 156 480 C 78 480 32 434 32 356 L 32 156 C 32 78 78 32 156 32 Z"
		fill="#DDD6CC"
	/>
	<path
		d="M 156 33.25 L 356 33.25 C 433.2 33.25 478.75 78.8 478.75 156 L 478.75 356 C 478.75 433.2 433.2 478.75 356 478.75 L 156 478.75 C 78.8 478.75 33.25 433.2 33.25 356 L 33.25 156 C 33.25 78.8 78.8 33.25 156 33.25 Z"
		stroke="#C5BDB1"
		stroke-width="2.5"
	/>
	<rect x="76" y="84" width="360" height="352" rx="72" fill="#C4BCB0" />
	<rect x="76" y="74" width="360" height="344" rx="70" fill="#FAF7F2" />
	<g fill="#232220">
		<circle cx="210" cy="268" r="22" />
		<circle cx="274" cy="268" r="22" />
		<circle cx="242" cy="323.4" r="22" />
		<circle cx="178" cy="323.4" r="22" />
		<circle cx="146" cy="268" r="22" />
		<circle cx="178" cy="212.6" r="22" />
		<circle cx="242" cy="212.6" r="22" />
	</g>
	<!-- Live Model Health LED -->
	<circle
		cx="348"
		cy="154"
		r="56"
		fill={ledHalo}
		style="transition: fill 200ms ease;"
	/>
	<circle
		cx="348"
		cy="154"
		r="36"
		fill={ledFill}
		style="transition: fill 200ms ease;"
	/>
	<rect x="220" y="384" width="72" height="10" rx="5" fill="#D5CEC2" />
</svg>
