/**
 * The members a bundle keeps once the `leaving` threads leave it, or null if
 * that dissolves it: a bundle needs at least 2.
 */
export function membersAfterLeaving(threadIds: readonly string[], leaving: ReadonlySet<string>): string[] | null {
	const remaining = threadIds.filter((threadId) => !leaving.has(threadId));
	return remaining.length < 2 ? null : remaining;
}
