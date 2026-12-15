/**
 * Cursor Fast mode UI plugin, node half. Pure UI plugin: the empty apply
 * registers the row in the host Loader while the browser half ships via
 * `exports["./client"]`. Fast mode state and `/fast` command live in
 * `@deepseek-ai/dsh-agent-loop-cursor`.
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
