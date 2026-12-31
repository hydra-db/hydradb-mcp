/**
 * Optional visitor attribution id from the hosted MCP connection URL.
 *
 * The setup CLI accepts the same id as `--ref` and sends it as JSON `ref` on
 * POST /databases/claimable. A bad value is ignored, so a connection without a
 * usable ref behaves as it does today.
 *
 * Charset and length match `@hydradb/setup`: letters, digits, `.`, `_`, `:`
 * and `-`, at most 100 characters.
 */

/** Same characters the setup CLI and homepage accept. */
export const REF_SHAPE = /^[A-Za-z0-9._:-]{1,100}$/;

/** The id when it is usable; otherwise undefined. */
export function parseRef(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const id = value.trim();
	return REF_SHAPE.test(id) ? id : undefined;
}

/**
 * `ref` from a request URL query. Express may give a string or a repeated
 * value; only the first usable one is kept.
 */
export function refFromQuery(value: unknown): string | undefined {
	if (Array.isArray(value)) return parseRef(value[0]);
	return parseRef(value);
}
