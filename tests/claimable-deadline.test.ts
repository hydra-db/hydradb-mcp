import assert from "node:assert/strict";
import { test } from "node:test";

import { noApiKeyMessage } from "../src/config.js";

test("claimable onboarding follows setup's deadline instead of promising a fixed lifetime", () => {
	const message = noApiKeyMessage();

	assert.ok(message.includes("Claim it before the deadline shown by setup to keep the database."));
	assert.doesNotMatch(message, /\b\d+[ -]days?\b/i);
	assert.doesNotMatch(message, /free for/i);
});
