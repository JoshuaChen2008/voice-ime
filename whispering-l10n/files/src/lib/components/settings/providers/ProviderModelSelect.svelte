<script lang="ts">
	import * as Select from '@epicenter/ui/select';
	import {
		findCardAndModel,
		formatModelDisplayLabel,
		isSameModelRef,
		type ModelRef,
		type ProviderCard,
	} from '$lib/services/isomorphic/providers';

	const NULL_VALUE = '__none__';

	function encodeRef(ref: ModelRef): string {
		return `${encodeURIComponent(ref.providerId)}::${encodeURIComponent(ref.modelId)}`;
	}

	function decodeRef(raw: string): ModelRef | null {
		if (!raw || raw === NULL_VALUE) return null;
		const sep = raw.indexOf('::');
		if (sep <= 0) return null;
		return {
			providerId: decodeURIComponent(raw.slice(0, sep)),
			modelId: decodeURIComponent(raw.slice(sep + 2)),
		};
	}

	let {
		id,
		cards,
		value = null,
		onchange,
		allowNull = false,
		nullLabel = 'None',
		placeholder = 'Select a model',
		excludeRef = null,
		disabled = false,
		class: className = 'w-full',
	}: {
		id?: string;
		cards: readonly ProviderCard[];
		value: ModelRef | null;
		onchange: (next: ModelRef | null) => void;
		allowNull?: boolean;
		nullLabel?: string;
		placeholder?: string;
		excludeRef?: ModelRef | null;
		disabled?: boolean;
		class?: string;
	} = $props();

	const selectableGroups = $derived(
		cards
			.filter((card) => card.enabled)
			.map((card) => ({
				card,
				models: card.models.filter(
					(model) =>
						!isSameModelRef(excludeRef, {
							providerId: card.id,
							modelId: model.id,
						}),
				),
			}))
			.filter((group) => group.models.length > 0),
	);

	const encodedValue = $derived(value ? encodeRef(value) : NULL_VALUE);

	const triggerInfo = $derived.by(() => {
		if (!value) {
			return {
				text: allowNull ? nullLabel : placeholder,
				isTechnical: false,
				isWarning: false,
			};
		}
		const found = findCardAndModel(cards, value);
		if (!found) {
			return {
				text: `${value.modelId} (removed)`,
				isTechnical: true,
				isWarning: true,
			};
		}
		const modelText = found.model
			? formatModelDisplayLabel(found.model)
			: value.modelId;
		if (!found.card.enabled) {
			return {
				text: `${found.card.name} / ${modelText}`,
				isTechnical: true,
				isWarning: true,
			};
		}
		return {
			text: `${found.card.name} / ${modelText}`,
			isTechnical: true,
			isWarning: false,
		};
	});
</script>

<Select.Root
	type="single"
	value={encodedValue}
	{disabled}
	onValueChange={(raw) => {
		onchange(decodeRef(raw));
	}}
>
	<Select.Trigger {id} class={className}>
		{#if triggerInfo.isTechnical}
			<span
				data-no-translate
				class={triggerInfo.isWarning
					? 'truncate text-warning'
					: 'truncate'}
			>
				{triggerInfo.text}
			</span>
		{:else}
			<span class="truncate text-muted-foreground">
				{triggerInfo.text}
			</span>
		{/if}
	</Select.Trigger>
	<Select.Content>
		{#if allowNull}
			<Select.Item value={NULL_VALUE} label={nullLabel} />
		{/if}
		{#if selectableGroups.length === 0}
			<div class="px-2.5 py-2 text-xs text-muted-foreground">
				No enabled providers with saved models yet.
			</div>
		{:else}
			{#each selectableGroups as group (group.card.id)}
				<Select.Group>
					<Select.GroupHeading>
						<span data-no-translate>{group.card.name}</span>
					</Select.GroupHeading>
					{#each group.models as model (model.id)}
						{@const ref = { providerId: group.card.id, modelId: model.id }}
						{@const display = formatModelDisplayLabel(model)}
						<Select.Item value={encodeRef(ref)} label={display}>
							<div class="flex min-w-0 flex-col">
								<span data-no-translate class="truncate text-sm">
									{display}
								</span>
								{#if model.label && model.label !== model.id}
									<span
										data-no-translate
										class="truncate font-mono text-[11px] text-muted-foreground"
									>
										{model.id}
									</span>
								{/if}
							</div>
						</Select.Item>
					{/each}
				</Select.Group>
			{/each}
		{/if}
	</Select.Content>
</Select.Root>
