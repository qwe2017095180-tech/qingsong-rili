export const DEFAULT_THEME_COLOR = '#3b87d6';

export function normalizeThemeColor(value) {
  return typeof value === 'string' && value.length === 7 && /^#[0-9a-f]{6}$/i.test(value)
    ? value.toLowerCase()
    : DEFAULT_THEME_COLOR;
}
