/**
 * The shared analytics sanitizer (src/sanitize.ts), on the dashboard's test
 * vectors (dashboard next-app/src/lib/__tests__/sanitizeAnalytics.test.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { sanitize, sanitizeAnalyticsUrl } from "../src/sanitize.js";

test("removes secret properties recursively and scrubs all three analytics URLs", () => {
	const properties = sanitize({
		token: "project-key",
		api_key: "api-secret",
		$current_url: "https://dashboard.hydradb.com/verify-signin?TOKEN=magic&email=customer@example.com#secret",
		$referrer: "https://dashboard.hydradb.com/oauth/authorize?state=secret&code_challenge=secret",
		$set_once: {
			$initial_current_url: "https://dashboard.hydradb.com/context?db=customer&collection=medical&utm_source=partner",
		},
		nested: [{ Authorization: "Bearer auth", Password: "password", clientSecret: "secret", count: 1 }],
	});

	assert.deepEqual(JSON.parse(JSON.stringify(properties)), {
		$current_url: "https://dashboard.hydradb.com/verify-signin",
		$referrer: "https://dashboard.hydradb.com/oauth/authorize",
		$set_once: { $initial_current_url: "https://dashboard.hydradb.com/context?utm_source=partner" },
		nested: [{ count: 1 }],
	});
});

test("removes URL credentials and fragments from replay network metadata", () => {
	assert.equal(
		sanitizeAnalyticsUrl("https://user:password@dashboard.hydradb.com/upgrade?session_id=cs_test#fragment"),
		"https://dashboard.hydradb.com/upgrade",
	);
});

test("keeps the MCP attribution properties and a property named __proto__ as data", () => {
	const properties = sanitize(JSON.parse('{"api_key_id":"hk_live_abc","workspace_id":"ws1","$groups":{"workspace":"ws1"},"__proto__":{"x":1}}'));

	assert.equal(
		JSON.stringify(properties),
		'{"api_key_id":"hk_live_abc","workspace_id":"ws1","$groups":{"workspace":"ws1"},"__proto__":{"x":1}}',
	);
	assert.equal(Object.getPrototypeOf(properties), null);
});
