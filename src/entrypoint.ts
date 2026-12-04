import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface EntryPointOptions {
	/** Compare as Windows paths. Defaults to the platform this process runs on. */
	windows?: boolean;
	/** Resolves symbolic links. Tests replace it; the default reads the disk. */
	realpath?: (file: string) => string;
}

/**
 * True when `moduleUrl` (a module's `import.meta.url`) is the file node was
 * asked to run (`scriptPath`, normally `process.argv[1]`).
 *
 * The check compares file paths, not strings. A string check such as
 * `import.meta.url === \`file://${process.argv[1]}\`` fails on Windows, where
 * argv[1] is `C:\…\dist\http.js` and the URL is `file:///C:/…/dist/http.js`.
 * Both sides go through realpath, because node runs a symbolic link's target
 * and reports the target in `import.meta.url`. Windows paths are compared
 * without case, as the file system does.
 */
export function isEntryPoint(
	moduleUrl: string,
	scriptPath: string | undefined,
	options: EntryPointOptions = {},
): boolean {
	if (!scriptPath) return false;

	const windows = options.windows ?? process.platform === "win32";
	const paths = windows ? path.win32 : path.posix;
	const realpath = options.realpath ?? realpathSync;

	const real = (file: string) => {
		try {
			return realpath(file);
		} catch {
			return file;
		}
	};

	let modulePath: string;

	try {
		modulePath = fileURLToPath(moduleUrl, { windows });
	} catch {
		return false;
	}

	const script = real(paths.resolve(scriptPath));
	const self = real(modulePath);

	return windows ? script.toLowerCase() === self.toLowerCase() : script === self;
}
