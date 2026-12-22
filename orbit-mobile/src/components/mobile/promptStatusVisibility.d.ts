export type MobilePromptStatusCategory = 'pending' | 'running' | 'other' | 'completed';
export const MOBILE_PROMPT_STATUS_CATEGORY_MAP: Readonly<Record<string, MobilePromptStatusCategory>>;
export function mobilePromptStatusCategory(value: unknown): MobilePromptStatusCategory;
export function mobilePromptStatusLabel(value: unknown): string;
