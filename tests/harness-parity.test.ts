import assert from "node:assert/strict";
import { test } from "node:test";
import { comparable, type ToolAnswer } from "../e2e/harness.js";

const answer: ToolAnswer = {
	isError: false,
	text: "Source stable-id",
	structured: {
		request_id: "request-a",
		items: [{ id: "stable-id", request_id: "payload-id", acl: ["alice"] }],
		scope_notice: { database: "db", collection: "notes" },
		warnings: [{ code: "warning", message: "Keep this warning" }],
	},
	ms: 1,
};

test("transport parity ignores only the per-call top-level request ID without mutating the answer", () => {
	const original = structuredClone(answer);
	const other = { ...answer, structured: { ...answer.structured, request_id: "request-b" }, ms: 2 };
	assert.equal(comparable(answer), comparable(other));
	assert.deepEqual(answer, original);
});

test("transport parity still detects changed source IDs, payload IDs, ACLs, scopes, warnings and text", () => {
	for (const changed of [
		{ ...answer, text: "Source other-id" },
		{ ...answer, isError: true },
		{ ...answer, structured: { ...answer.structured, items: [{ id: "other-id", request_id: "payload-id", acl: ["alice"] }] } },
		{ ...answer, structured: { ...answer.structured, items: [{ id: "stable-id", request_id: "other-payload-id", acl: ["alice"] }] } },
		{ ...answer, structured: { ...answer.structured, items: [{ id: "stable-id", request_id: "payload-id", acl: ["bob"] }] } },
		{ ...answer, structured: { ...answer.structured, scope_notice: { database: "other-db", collection: "notes" } } },
		{ ...answer, structured: { ...answer.structured, warnings: [] } },
	]) assert.notEqual(comparable(answer), comparable(changed));
});

test("transport parity still detects missing or empty request metadata", () => {
	for (const requestId of [undefined, "", null]) {
		assert.notEqual(comparable(answer), comparable({ ...answer, structured: { ...answer.structured, request_id: requestId } }));
	}
});
