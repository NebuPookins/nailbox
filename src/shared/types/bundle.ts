export interface BundleDto {
	bundleId: string;
	readonly threadIds: readonly string[];
	createdAt: number;
}
