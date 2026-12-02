// One quoting rule for every stderr line that repeats user input (a Host
// header, a CLI argument, log metadata).
//
// JSON.stringify escapes C0 controls, but not DEL, C1 controls (U+0080 to
// U+009F, where U+009B is the 8-bit CSI that some terminals act on), the
// Unicode line separators or the bidi controls. A Host byte 0x9B reaches Node
// as U+009B, so those are escaped here as \uXXXX too.

const UNSAFE = /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** JSON text with every character a terminal could act on escaped as \uXXXX. */
export function escapeJson(json: string): string {
	return json.replace(UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** `text` as a JSON string, safe to write to a terminal. */
export function quote(text: string): string {
	return escapeJson(JSON.stringify(text));
}
