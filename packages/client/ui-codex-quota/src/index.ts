/**
 * Codex quota UI plugin, node half. Pure UI plugin: the empty apply registers
 * the row in the host Loader while the browser half ships via
 * `exports["./client"]`. Quota queries live in `@deepseek-ai/dsh-agent-loop-codex/quota`.
 * @module @deepseek-ai/dsh-client-ui-codex-quota
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
