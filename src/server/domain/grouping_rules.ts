import type {AppConfig} from '../types/config.js';
import type {GroupingRulesConfig} from '../../shared/types/grouping_rules.js';
import {normalizeGroupingRulesConfig} from '../validation/contracts.js';

export function getEmailGroupingRules(config: AppConfig): GroupingRulesConfig {
	return normalizeGroupingRulesConfig(config.emailGroupingRules);
}
