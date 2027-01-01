export type GroupingCondition =
	| {type: 'sender_name'; value: string}
	| {type: 'sender_email'; value: string}
	| {type: 'subject'; value: string};

export type SortType = 'mostRecent' | 'shortest';

export type ConditionType = GroupingCondition['type'];

export interface GroupingRule {
	name: string;
	priority: number;
	sortType: SortType;
	conditions: GroupingCondition[];
}

export interface GroupingRulesConfig {
	rules: GroupingRule[];
}

/** A rule as read, not edited; a GroupingRule is one of these. */
export interface ReadonlyGroupingRule {
	readonly name: string;
	readonly priority: number;
	readonly sortType: SortType;
	readonly conditions: ReadonlyArray<Readonly<GroupingCondition>>;
}

export interface ReadonlyGroupingRulesConfig {
	readonly rules: readonly ReadonlyGroupingRule[];
}

export const WHEN_I_HAVE_TIME_SUFFIX = ' - When I Have Time';

/** The group starred items, other than "when I have time" ones, are also shown in, above all other groups. */
export const STARRED_GROUP = 'Starred';

/** The group raised follow-up reminders are shown in, between "Others" and the rules' groups. */
export const AWAITING_REPLY_GROUP = 'Awaiting reply';

/**
 * The groups an item is shown in, given the names of the rules it matches (in
 * rule order). Rules are views, not a sort: the item appears once under each
 * distinct matching rule name, and only falls into "Others" when it matches
 * none. "When I have time" items go to each group's When I Have Time section.
 */
export function groupLabelsFor(isWhenIHaveTime: boolean, matchedRuleNames: readonly string[]): string[] {
	const baseLabels = matchedRuleNames.length > 0 ? [...new Set(matchedRuleNames)] : ['Others'];
	return isWhenIHaveTime ? baseLabels.map((label) => `${label}${WHEN_I_HAVE_TIME_SUFFIX}`) : baseLabels;
}
