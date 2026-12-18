/**
 * Cursor settings UI plugin, node half. Pure UI plugin: the empty apply
 * registers the row in the host Loader while the browser half ships via
 * `exports["./client"]`. Login and credential writes live on the Host.
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
