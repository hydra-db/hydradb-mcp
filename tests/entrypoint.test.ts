import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isEntryPoint } from "../src/entrypoint.js";

/** No symbolic links: every path is its own real path. */
const noLinks = (file: string) => file;

// `fileURLToPath(url, { windows })` arrived in Node 20.13 and 22.1. On older
// Node the option is ignored, so a Windows path cannot be built on Linux. The
// windows-latest CI job covers real Windows on every Node.
const canSimulateWindows = (() => {
	try {
		return fileURLToPath("file:///C:/a", { windows: true }) === "C:\\a";
	} catch {
		return false;
	}
})();

const windowsOnly = { skip: canSimulateWindows ? false : "this Node cannot build Windows paths" };

test("a POSIX script path matches its own module URL", () => {
	assert.equal(
		isEntryPoint("file:///srv/app/dist/http.js", "/srv/app/dist/http.js", {
			windows: false,
			realpath: noLinks,
		}),
		true,
	);
});

test("another script does not match, so importing http.js does not start a server", () => {
	assert.equal(
		isEntryPoint("file:///srv/app/dist/http.js", "/srv/app/dist/cli.js", {
			windows: false,
			realpath: noLinks,
		}),
		false,
	);
});

test("a path with a space matches its percent-encoded URL", () => {
	assert.equal(
		isEntryPoint("file:///home/a%20user/app/dist/http.js", "/home/a user/app/dist/http.js", {
			windows: false,
			realpath: noLinks,
		}),
		true,
	);
});

test("a symbolic link to the module matches through realpath", () => {
	const links = new Map([["/usr/local/bin/hydra-http", "/srv/app/dist/http.js"]]);

	assert.equal(
		isEntryPoint("file:///srv/app/dist/http.js", "/usr/local/bin/hydra-http", {
			windows: false,
			realpath: (file) => links.get(file) ?? file,
		}),
		true,
	);
});

test("no script path never matches", () => {
	assert.equal(isEntryPoint("file:///srv/app/dist/http.js", undefined), false);
	assert.equal(isEntryPoint("file:///srv/app/dist/http.js", ""), false);
});

test("a URL that is not a file URL never matches", () => {
	assert.equal(
		isEntryPoint("data:text/javascript,0", "/srv/app/dist/http.js", { windows: false }),
		false,
	);
});

// OSS-92: `node dist\http.js` on Windows. argv[1] is `C:\app\dist\http.js` and
// the module URL is `file:///C:/app/dist/http.js`. The old string check,
// `import.meta.url === \`file://${process.argv[1]}\``, never matched them.
test("a Windows script path matches its module URL", windowsOnly, () => {
	const url = "file:///C:/app/dist/http.js";
	const argv1 = "C:\\app\\dist\\http.js";

	assert.notEqual(url, `file://${argv1}`, "the old string check fails here");
	assert.equal(isEntryPoint(url, argv1, { windows: true, realpath: noLinks }), true);
});

test("a Windows path matches with a lower-case drive letter", windowsOnly, () => {
	assert.equal(
		isEntryPoint("file:///C:/app/dist/http.js", "c:\\app\\dist\\http.js", {
			windows: true,
			realpath: noLinks,
		}),
		true,
	);
});

test("a Windows path with a space matches its percent-encoded URL", windowsOnly, () => {
	assert.equal(
		isEntryPoint(
			"file:///C:/Program%20Files/hydra/dist/http.js",
			"C:\\Program Files\\hydra\\dist\\http.js",
			{ windows: true, realpath: noLinks },
		),
		true,
	);
});

test("another Windows script does not match", windowsOnly, () => {
	assert.equal(
		isEntryPoint("file:///C:/app/dist/http.js", "C:\\app\\dist\\cli.js", {
			windows: true,
			realpath: noLinks,
		}),
		false,
	);
});

// The folder name has a space, as in `C:\Program Files`, so the URL side is
// percent-encoded. The Windows CI job runs this on a real Windows disk.
test("on the real file system, the file and a link to it both match", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "hydradb entry-")));

	try {
		const file = join(dir, "http.js");
		writeFileSync(file, "");
		const url = pathToFileURL(file).href;

		assert.match(url, /%20/);
		assert.equal(isEntryPoint(url, file), true);
		assert.equal(isEntryPoint(url, join(dir, "other.js")), false);

		// Creating a link needs extra rights on Windows; the link case is
		// covered there by the stubbed test above.
		if (process.platform !== "win32") {
			const link = join(dir, "link.js");
			symlinkSync(file, link);
			assert.equal(isEntryPoint(url, link), true);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
