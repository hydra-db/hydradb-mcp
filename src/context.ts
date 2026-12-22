import type { HydraDB as SDK } from "@hydradb/sdk";
import { z } from "zod";

import { cut, idText, jsonText, oneLine, storedTextMarkers } from "./stored-text.js";

/**
 * The renderer reads SDK payloads directly.
 *
 * There used to be a snake_case mirror of every one of these shapes in
 * `src/types.ts`, with adapters mapping the SDK's camelCase onto it purely so
 * this file could keep its original field names. That bought nothing and cost a
 * translation layer that had to be kept in step with the SDK by hand — and did
 * silently drop a field once (`sourceChunkIds`).
 *
 * Triplet innards stay snake_case even here: the SDK types `relation`/`source`/
 * `target` as `Record<string, unknown>`, so the wire shape passes through
 * untouched and `formatTriplet` needs no translation either.
 */
type RecallResponse = SDK.SearchV2RetrievalResult;
type ScoredPath = SDK.SearchScoredPathResponse;

/**
 * A path triplet as either SDK delivers it. SDK 2.1.8 types the relation and
 * converts it to camelCase; earlier SDKs left it as the wire's snake_case. Both
 * are read, the way the SDK's own `buildString` does.
 */
type PathTriplet = {
	source?: { name?: string | null };
	relation?: {
		canonicalPredicate?: string;
		canonical_predicate?: string;
		rawPredicate?: string;
		raw_predicate?: string;
		context?: string;
		chunkId?: string | null;
		chunk_id?: string | null;
		temporalDetails?: string | null;
		temporal_details?: string | null;
		timestamp?: unknown;
	};
	target?: { name?: string | null };
};

/**
 * A chunk's readable text, unwrapping the v2 source envelope when present.
 *
 * Ingest can store a chunk whose body is the serialised source record rather
 * than the text itself:
 *
 *     {"id":"s9","tenant_id":"t","content":{"text":"the actual body"}}
 *
 * Rendered verbatim, that ships ids, tenant identifiers and JSON punctuation
 * into the prompt in place of the content, and the reader has to parse it back
 * out. The SDK's own renderer unwraps this (`dist/helpers/buildString.js`).
 * The rest of this file follows that helper's graph rendering — triplets with
 * dates, per-chunk relations, the metadata line, dated facts — while keeping
 * what it lacks: source ids, extra context, `raw_predicate`, dedupe and the
 * output budget.
 *
 * The wire format is snake_case regardless of SDK casing, so the keys checked
 * here are the wire ones. Anything that does not match the envelope shape is
 * returned untouched — a chunk that legitimately begins and ends with braces is
 * left alone.
 */
function extractChunkText(chunkContent: string | undefined): string {
	if (!chunkContent) return "";
	const trimmed = chunkContent.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return trimmed;

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return trimmed;
	}
	if (typeof parsed !== "object" || parsed === null) return trimmed;

	// Unwrap ONLY when nothing would be lost by doing so.
	//
	// A nested `content.text` is not evidence of an envelope, and neither is an
	// `id` alongside it — a user can legitimately store
	// `{"id":"cfg","content":{"text":"..."},"version":2}`, and unwrapping that
	// discards `version` silently, turning a stored document into one of its
	// fragments. So instead of guessing what an envelope looks like, check the
	// inverse: every key we are about to drop must be one the envelope is known
	// to carry. An unrecognised sibling means this is someone's document, and it
	// is returned untouched.
	//
	// The asymmetry is deliberate. Leaving a real envelope wrapped is ugly;
	// unwrapping a real document destroys data.
	const record = parsed as Record<string, unknown>;
	// Only SCOPING keys. These are identifiers the server stamps on a record;
	// they carry nothing the user wrote, so discarding them loses nothing.
	//
	// The previous allowlist also contained `title`, `metadata`, `timestamp` and
	// friends. Those ARE envelope fields, but they also carry user data — so a
	// document with any of them populated was being reduced to its content.text
	// and the rest silently dropped. Three rounds of narrowing the guess did not
	// fix that, because the premise was wrong: the test cannot be "does this look
	// like an envelope", it has to be "is there anything here to lose".
	const SCOPING_KEYS = new Set([
		"content",
		"id",
		"tenant_id",
		"sub_tenant_id",
		"source_id",
		"chunk_id",
	]);

	// Any other key holding an actual value means this is someone's document.
	// Empty strings, nulls and empty objects are not data, so a bare envelope
	// carrying `"title": ""` still unwraps.
	const hasData = (value: unknown): boolean => {
		if (value == null) return false;
		if (typeof value === "string") return value.trim() !== "";
		if (Array.isArray(value)) return value.length > 0;
		if (typeof value === "object") return Object.keys(value).length > 0;
		return true;
	};
	const wouldLoseSomething = Object.entries(record).some(
		([key, value]) => !SCOPING_KEYS.has(key) && hasData(value),
	);
	if (wouldLoseSomething) return trimmed;

	// And require a field that is unambiguously OURS. `id` alone is not — a
	// user's own document can carry one. `tenant_id`/`sub_tenant_id` are internal
	// scoping fields the server stamps on; a hand-written document has neither.
	const looksLikeSource = ["tenant_id", "sub_tenant_id"].some(
		(key) => typeof record[key] === "string",
	);
	if (!looksLikeSource) return trimmed;

	const content = record.content;
	if (typeof content === "object" && content !== null) {
		for (const key of ["text", "markdown"] as const) {
			const value = (content as Record<string, unknown>)[key];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
	}
	return trimmed;
}

/**
 * Best-known date for a relation, as the SDK's `buildString` reports it: the
 * extraction's resolved `temporal_details` when it dated the fact, else the
 * relation's stored timestamp (unix seconds, milliseconds tolerated).
 */
function relationWhen(rel: PathTriplet["relation"]): string | undefined {
	const td = rel?.temporalDetails ?? rel?.temporal_details;
	if (typeof td === "string" && td.trim()) return td.trim().slice(0, 10);
	return epochDate(rel?.timestamp) ?? (typeof rel?.timestamp === "string" && rel.timestamp ? rel.timestamp.slice(0, 10) : undefined);
}

function epochDate(epoch: unknown): string | undefined {
	if (epoch == null || epoch === "" || epoch === 0) return undefined;
	let e = Number(epoch);
	if (!Number.isFinite(e) || e <= 0) return undefined;
	if (e > 1e11) e /= 1000;
	return new Date(e * 1000).toISOString().slice(0, 10);
}

/**
 * One relation, in the SDK `buildString` shape:
 * `[source] → predicate → [target] (as of date): context`.
 *
 * The date matters: the graph holds facts that were true once and are not now,
 * and without it the reader cannot tell a superseded fact from a current one.
 * `raw_predicate` is still preferred over the canonical one — it is the wording
 * the source actually used.
 */
function formatTriplet(triplet: PathTriplet, indent = "  "): string {
	const src = triplet.source?.name ?? "?";
	const rel = triplet.relation;
	const predicate =
		rel?.rawPredicate ??
		rel?.raw_predicate ??
		rel?.canonicalPredicate ??
		rel?.canonical_predicate ??
		"related to";
	const tgt = triplet.target?.name ?? "?";
	const when = relationWhen(rel);
	const ctx = rel?.context?.trim();

	return indent + oneLine(`[${src}] → ${predicate} → [${tgt}]${when ? ` (as of ${when})` : ""}${ctx ? `: ${ctx}` : ""}`);
}

/**
 * Keys the server sets when a query names an item (a ticket key such as
 * REV-2933): `app_links` on the named item lists what it is linked to, and
 * `app_relation` on each linked item says how. They get lines of their own
 * (see trailLines) instead of riding the metadata line.
 */
const TRAIL_KEYS = new Set(["app_links", "app_relation"]);

/**
 * The trail lines for a chunk: which items the named one links to, and why a
 * linked item is here. Buried in the metadata line they read as one more
 * attribute; as their own lines they are the next hops to follow — query a
 * linked key to walk the trail (epic -> child -> linked outcome).
 */
function trailLines(chunk: Parameters<typeof metadataLine>[0]): string[] {
	const merged = { ...(chunk.additionalMetadata ?? {}), ...(chunk.metadata ?? {}) };
	const lines: string[] = [];

	// The server writes both trail keys as strings.
	const relation = String(merged.app_relation ?? "").trim();

	if (relation !== "") lines.push(oneLine(`Relation: ${relation}`));

	const links = String(merged.app_links ?? "").trim();

	if (links !== "") lines.push(oneLine(`Links (query a key to follow it): ${links}`));

	return lines;
}

/**
 * The chunk's metadata as one line, merged the way `buildString` merges it:
 * the free-form per-document map first, then schema-backed metadata, which wins
 * a key conflict because it is the validated one.
 *
 * Both maps hold values the caller chose to attach at ingest — dates, types,
 * flags — and dropping them here discarded them one step before the model saw
 * them. `title` is skipped because it is already the `Source:` line.
 */
function metadataLine(chunk: Pick<SDK.SearchV2Chunk, "additionalMetadata" | "metadata">): string | undefined {
	const merged: Record<string, unknown> = { ...(chunk.additionalMetadata ?? {}), ...(chunk.metadata ?? {}) };
	const parts: string[] = [];
	for (const key of Object.keys(merged).sort()) {
		if (key === "title" || TRAIL_KEYS.has(key)) continue;
		const value = merged[key];
		if (value == null) continue;
		const rendered = typeof value === "object" ? JSON.stringify(value) : String(value);
		if (rendered === "") continue;
		parts.push(`${key}: ${rendered}`);
	}

	return parts.length > 0 ? oneLine(`Metadata: ${parts.join(" | ")}`) : undefined;
}

const temporalFilterInfo = z.object({ applied: z.boolean().optional() });

/** The older temporal diagnostic, under the SDK's spelling or the wire's. */
const temporalDiagnostic = z.object({
	temporalFilter: temporalFilterInfo.optional(),
	temporal_filter: temporalFilterInfo.optional(),
});

/**
 * Dated facts from a temporal query, ported from `buildString`.
 *
 * A response that still carries the older `temporal_filter` diagnostic and
 * says it was not applied renders nothing, rather than implying no dated facts
 * exist. SDK 2.1.8 no longer types that diagnostic, and a response without it
 * renders its facts, as the SDK's `buildString` does.
 */
function formatTemporal(response: RecallResponse): string[] {
	const diagnostic = temporalDiagnostic.safeParse(response);

	const filter = diagnostic.success
		? (diagnostic.data.temporalFilter ?? diagnostic.data.temporal_filter)
		: undefined;

	if (filter != null && !filter.applied) return [];

	const lines: string[] = [];
	const dur = response.temporalDuration;
	if (dur?.days != null) {
		lines.push(
			`COMPUTED DURATION: ${dur.days} days${dur.approximate ? " (approximate)" : ""} ` +
				`(${dur.fromDate} → ${dur.toDate})`,
		);
	}
	const facts: string[] = [];
	for (const f of response.temporalFacts ?? []) {
		const start = epochDate(f.eventStart);
		const end = epochDate(f.eventEnd);
		let when = start && end && end !== start ? ` | ${start} → ${end}` : start ? ` | ${start}` : end ? ` | until ${end}` : "";
		if (when && (f.datePrecision === "month" || f.datePrecision === "year")) when += ` (~${f.datePrecision})`;
		const phrase = f.evidencePhrase?.trim();
		facts.push(oneLine(`  [${f.subject ?? ""}] → ${f.relation ?? ""} → [${f.object ?? ""}]${when}${phrase ? ` — "${phrase}"` : ""}`));
	}
	if (facts.length > 0) lines.push("Dated Facts (event dates resolved from the sources):", ...facts);
	return lines;
}

/**
 * Normalised form for comparing two bodies. Retrieval returns overlapping
 * windows over the same source, and they rarely differ by more than whitespace.
 */
function normalise(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Chunk indices whose body is wholly contained in another chunk's body.
 *
 * The API returns overlapping windows, so a short chunk is frequently a literal
 * substring of a longer one — in a live 15-chunk sample, 4 were fully contained
 * in another, roughly a quarter of the body re-sent for nothing.
 *
 * Ties are resolved by keeping the earlier (higher-ranked) chunk, and identical
 * bodies collapse to one. O(n^2) over at most 50 items is free.
 */
function containedChunkIndices(
	bodies: string[],
	sourceIds: (string | undefined)[],
): Map<number, number> {
	const normalised = bodies.map(normalise);
	/** duplicate chunk index -> the 1-based chunk number holding the same text. */
	const dropped = new Map<number, number>();

	for (let i = 0; i < normalised.length; i++) {
		if (dropped.has(i)) continue;
		const a = normalised[i]!;
		if (a === "") continue;
		for (let j = 0; j < normalised.length; j++) {
			if (i === j || dropped.has(j)) continue;
			const b = normalised[j]!;
			if (b === "") continue;

			// Only within ONE source. Two different sources can legitimately hold
			// the same sentence — a policy quoted in two documents, the same fact
			// recorded twice — and suppressing one of those does not remove
			// duplication, it removes a MATCH: its id, score and graph relations
			// all disappear, and the caller can no longer discover that source.
			// The duplication this exists to remove is the overlapping windows
			// retrieval returns over a single source.
			const sameSource =
				sourceIds[i] != null && sourceIds[i] === sourceIds[j];
			if (!sameSource) continue;

			// Point BACKWARDS only. Truncation drops sections from the end, so a
			// pointer to an earlier chunk always resolves; one aimed forward can
			// name a chunk the budget removed, leaving the caller told the text is
			// in "Chunk 12" when there is no Chunk 12.
			if (i >= j) continue;
			// Keep the longer body; on an exact tie keep whichever ranked first.
			const keepsI = a.length > b.length || (a.length === b.length && i < j);
			if (keepsI && a.includes(b)) dropped.set(j, i + 1);
		}
	}
	return dropped;
}

/**
 * How many chunks the renderer will actually emit.
 *
 * The caller needs this for its "Found N" header. Reporting the raw chunk count
 * there while the body shows fewer is the same disagreement the removed summary
 * block had, reintroduced by deduping.
 */
export function renderedChunkCount(response: RecallResponse): number {
	const chunks = response.chunks ?? [];
	// Every chunk is still rendered; only duplicated BODIES are collapsed.
	return chunks.length;
}

/**
 * The context family a recalled chunk belongs to, from its `sourceType`.
 *
 * The API stamps a memory's chunks `memory`; a knowledge source carries its
 * own type (`document`, `slack`, `notion`, ...). Unknown when the API sent no
 * type, so nothing is claimed then.
 */
export function chunkKind(sourceType: string | null | undefined): "memory" | "knowledge" | undefined {
	if (sourceType == null || sourceType === "") return undefined;

	return sourceType === "memory" ? "memory" : "knowledge";
}

/**
 * Render, and report how many chunks the caller can actually see.
 *
 * `buildRecalledContext` returns only the text, so a caller counting chunks had
 * to compute that separately — and any count computed before the total-character
 * budget applies overstates what survived it. The header and the body must
 * describe the same thing.
 */
/** Room reserved for the truncation notice itself, so it also fits. */
const TRUNCATION_NOTE_ALLOWANCE = 240;

export function renderRecalledContext(
	response: RecallResponse,
	opts?: Parameters<typeof buildRecalledContext>[1],
): { text: string; shown: number } {
	// The count comes from the renderer, which knows exactly how many sections it
	// emitted. Deriving it by matching /^Chunk \d+/ over the finished text meant a
	// stored body containing a line like "Chunk 5 of the manual" was counted as a
	// rendered section, so `Found N` announced more matches than existed — the
	// same header/body disagreement this PR removed, reintroduced by the fix for
	// it.
	return render(response, opts);
}

export function buildRecalledContext(
	response: RecallResponse,
	opts?: Parameters<typeof render>[1],
): string {
	return render(response, opts).text;
}

function render(
	response: RecallResponse,
	opts?: {
		maxGroupOccurrences?: number;
		minEvidenceScore?: number;
		/**
		 * Per-chunk body ceiling. Unset renders every chunk in full, which is what
		 * `detail: "full"` asks for.
		 */
		maxChunkChars?: number;
		/** Drop the Extra Context blocks entirely (compact mode). */
		includeExtraContext?: boolean;
		/** Total character ceiling for the whole rendering. */
		maxTotalChars?: number;
	},
): { text: string; shown: number } {
	// No floor by default, matching the SDK's `buildString`. The 0.4 floor this
	// used to apply predates the server's current relation scoring: live
	// chunk_relations now score 0.05–0.13 while being exactly the facts the chunk
	// was extracted into, so the floor removed every per-chunk relation and the
	// section never rendered. A caller can still pass one.
	const minScore = opts?.minEvidenceScore ?? 0;
	const maxGroupOccurrences = opts?.maxGroupOccurrences;
	const maxChunkChars = opts?.maxChunkChars;
	const includeExtraContext = opts?.includeExtraContext ?? true;

	const chunks = response.chunks ?? [];
	const graphCtx = response.graphContext ?? {
		queryPaths: [],
		chunkRelations: [],
		chunkIdToGroupIds: {},
	};
	const extraContextMap = response.additionalContext ?? {};

	const rawRelations: ScoredPath[] = graphCtx.chunkRelations ?? [];
	// A list per group id, not one relation. A response can repeat a group id:
	// prod `type: "all"` numbers knowledge and memory groups separately, so both
	// send `p_0` (OSS-206). Keyed by id alone, the later relation replaced the
	// earlier one and a chunk showed another source's facts. Each entry carries
	// its own key for the occurrence cap: the group id for the first relation
	// with that id (so unique-id output is unchanged), a suffixed key after it.
	// No prototype: a group id such as `constructor` must not find an
	// inherited member.
	const relationIndex: Record<string, [string, ScoredPath][]> = Object.create(null);

	for (let idx = 0; idx < rawRelations.length; idx++) {
		const relation = rawRelations[idx]!;
		if ((relation.relevancyScore ?? 0) < minScore) continue;
		const groupId = relation.groupId ?? `p_${idx}`;
		const bucket = relationIndex[groupId] ?? [];

		relationIndex[groupId] = bucket;
		bucket.push([bucket.length === 0 ? groupId : `${groupId}\u0000${bucket.length}`, relation]);
	}

	const indexedRelations = Object.values(relationIndex).flat();

	/** Whether the relation's triplets name this chunk as their source. */
	const tripletsNameChunk = (relation: ScoredPath, chunkUuid: string) =>
		// SAFETY: every PathTriplet field is optional and only read, and it
		// covers both SDKs' relation spellings.
		((relation.triplets ?? []) as PathTriplet[]).some(
			(t) => (t.relation?.chunkId ?? t.relation?.chunk_id) === chunkUuid,
		);

	// Direct chunk → relation links, the mapping the server states explicitly and
	// the one the SDK's own renderer reaches for first. Without it this renderer
	// had only the indirect route (group_id + chunk_id_to_group_ids) and the
	// triplet.chunk_id scan, so any relation the server linked ONLY via
	// source_chunk_ids was silently dropped from the output.
	const directRelations: Record<string, [string, ScoredPath][]> = {};

	for (const [key, relation] of indexedRelations) {
		for (const chunkId of relation.sourceChunkIds ?? []) {
			const bucket = directRelations[chunkId];

			if (bucket) bucket.push([key, relation]);
			else directRelations[chunkId] = [[key, relation]];
		}
	}

	const chunkToGroupIds = graphCtx.chunkIdToGroupIds ?? {};
	const consumedExtraIds = new Set<string>();
	const groupOccurrenceCounts: Record<string, number> = {};
	const chunkSections: string[] = [];
	const stored = storedTextMarkers();

	// Suppress chunks wholly contained in another chunk before rendering any of
	// them, so the numbering reflects what the caller actually receives.
	// Body collapsing is disabled when per-chunk trimming is on. Compact mode
	// already caps each body, so the duplication it would remove is small — and
	// the pointer could name a chunk whose RENDERED body was cut before the
	// shared text, promising content no rendered chunk actually contains.
	const contained =
		maxChunkChars == null
			? containedChunkIndices(
					chunks.map((c) => extractChunkText(c.chunkContent)),
					chunks.map((c) => c.id == null ? undefined : JSON.stringify([c.collection, c.id])),
				)
			: new Map<number, number>();
	// Extra context is deduped by CONTENT as well as by id: the same passage
	// arrives under different ids, and an id-keyed check never notices.
	// Maps a passage to the chunk number that already rendered it, so a later
	// chunk can point at it instead of either repeating it or losing the
	// association entirely.
	const seenExtraContent = new Map<string, number>();

	let rendered = 0;
	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i]!;
		rendered++;
		// A contained chunk is rendered, but its BODY is replaced with a pointer.
		// Only the text is duplicated: the id, score, graph relations and
		// extra-context references belong to THIS chunk and exist nowhere else,
		// so dropping the whole section would remove associations rather than
		// repetition — and take a discoverable source id with them.
		const bodyDuplicateOf = contained.get(i);
		const lines: string[] = [];

		// The id rides in the chunk header because this block is what a caller
		// actually reads. Without it a recall result is unactionable: there is no
		// value anywhere in the output that `hydradb_inspect` or `hydradb_delete`
		// will accept, so a follow-up means guessing an id or listing everything
		// and matching on prose.
		const chunkId = chunk.id;
		// The score lives here rather than in a separate summary block. It was the
		// only thing that block carried which this one did not, and reproducing it
		// meant re-sending a truncated copy of every chunk body to deliver one
		// percentage per chunk.
		const score =
			chunk.relevancyScore != null
				? `  (${Math.round(chunk.relevancyScore * 100)}%)`
				: "";

		// The family, so the id can go to a tool that takes `kind` (OSS-121).
		const kind = chunkKind(chunk.sourceType);
		lines.push(oneLine(`Chunk ${rendered}${chunkId ? `  [id: ${idText(chunkId)}]` : ""}${kind ? `  kind: ${kind}` : ""}${score}`));

		if (chunk.collection) lines.push(`Collection: ${jsonText(chunk.collection)}`);

		const meta = chunk.additionalMetadata ?? {};
		const title =
			chunk.sourceTitle || (meta as Record<string, string>).title;
		if (title) {
			lines.push(oneLine(`Source: ${title}`));
		}

		lines.push(...trailLines(chunk));
		const metaLine = metadataLine(chunk);
		if (metaLine) lines.push(metaLine);

		const bodyText = extractChunkText(chunk.chunkContent);
		if (bodyDuplicateOf != null) {
			lines.push(`(same text as Chunk ${bodyDuplicateOf})`);
		} else if (maxChunkChars != null && bodyText.length > maxChunkChars) {
			lines.push(
				stored.wrap(cut(bodyText, maxChunkChars)),
				`… [chunk truncated: ${bodyText.length} chars; ` +
					`use detail:"full" or ${"hydradb_inspect"} for the whole source]`,
			);
		} else {
			lines.push(stored.wrap(bodyText));
		}

		// The SDK types this optional where the old hand-written mirror had it
		// required. An absent uuid simply matches no relation, which is the
		// correct outcome — it must not throw and must not match everything.
		const chunkUuid = chunk.chunkUuid ?? "";
		const linkedGroupIds: string[] = chunkToGroupIds[chunkUuid] ?? [];

		const matchedRelations: ScoredPath[] = [];

		/** Take a relation for this chunk unless its group is already capped. */
		const take = (gid: string, relation: ScoredPath) => {
			const occurrences = groupOccurrenceCounts[gid] ?? 0;
			if (maxGroupOccurrences == null || occurrences < maxGroupOccurrences) {
				matchedRelations.push(relation);
				groupOccurrenceCounts[gid] = occurrences + 1;
			}
		};

		// Preferred route: the server said which chunks this relation came from.
		const direct = directRelations[chunkUuid] ?? [];
		for (const [gid, relation] of direct) {
			take(gid, relation);
		}

		// Track whether a lookup found any candidate groups (even if all were
		// capped) to avoid incorrectly falling through to the fallback path
		const hasLinkedGroups = linkedGroupIds.some(
			(gid) => !!relationIndex[gid],
		);

		// Indirect route, used only when the direct one produced no candidates —
		// running both would attach the same relation twice.
		if (direct.length === 0) {
			for (const gid of linkedGroupIds) {
				const candidates = relationIndex[gid];

				if (!candidates) continue;

				// One relation per id is the normal case. With a repeated id, take
				// the ones whose triplets name this chunk. If none does, keep the
				// last one, as before.
				const owned =
					candidates.length === 1
						? candidates
						: candidates.filter(([, rel]) => tripletsNameChunk(rel, chunkUuid));

				for (const [key, relation] of owned.length > 0 ? owned : candidates.slice(-1)) {
					take(key, relation);
				}
			}
		}

		if (
			matchedRelations.length === 0 &&
			!hasLinkedGroups &&
			direct.length === 0
		) {
			for (const [gid, rel] of indexedRelations) {
				if (tripletsNameChunk(rel, chunkUuid)) {
					const occurrences = groupOccurrenceCounts[gid] ?? 0;
					if (
						maxGroupOccurrences == null ||
						occurrences < maxGroupOccurrences
					) {
						matchedRelations.push(rel);
						groupOccurrenceCounts[gid] = occurrences + 1;
					}
				}
			}
		}

		const relationLines: string[] = [];
		for (const rel of matchedRelations) {
			const triplets = rel.triplets ?? [];
			if (triplets.length > 0) {
				for (const triplet of triplets) {
					relationLines.push(formatTriplet(triplet));
				}
			} else if (rel.combinedContext) {
				relationLines.push(oneLine(`  ${rel.combinedContext}`));
			}
		}

		if (relationLines.length > 0) {
			lines.push("Graph Relations:");
			lines.push(...relationLines);
		}

		const extraIds = includeExtraContext ? (chunk.extraContextIds ?? []) : [];
		if (extraIds.length > 0 && Object.keys(extraContextMap).length > 0) {
			const extraLines: string[] = [];
			for (const ctxId of extraIds) {
				if (consumedExtraIds.has(ctxId)) continue;
				const extraChunk = extraContextMap[ctxId];
				if (extraChunk) {
					consumedExtraIds.add(ctxId);
					const extraContent = extractChunkText(extraChunk.chunkContent);
					// Keying only on id let byte-identical passages through under
					// different ids — three ~700-char duplicates in one live sample.
					// The title is part of the key: the same passage attributed to a
					// different source is not a duplicate, it is a second citation,
					// and dropping it would strip that chunk's attribution.
					// Placement is the ONLY thing tying an extra-context block to its
					// chunk, so suppressing a repeat outright leaves that chunk looking
					// as though it referenced nothing. Cite where it was shown instead:
					// the association survives, and the passage is still sent once.
					const fingerprint = `${extraChunk.sourceTitle ?? ""}\u0000${normalise(extraContent)}`;
					const shownIn = fingerprint !== "" ? seenExtraContent.get(fingerprint) : undefined;
					if (shownIn != null) {
						extraLines.push(`  Related Context: (same as Chunk ${shownIn})`);
						continue;
					}
					if (fingerprint !== "") seenExtraContent.set(fingerprint, rendered);
					const extraTitle = extraChunk.sourceTitle ?? "";
					extraLines.push(
						oneLine(`  Related Context${extraTitle ? ` (${extraTitle})` : ""}:`),
						stored.wrap(extraContent),
					);
				}
			}
			if (extraLines.length > 0) {
				lines.push("Extra Context:");
				lines.push(...extraLines);
			}
		}

		chunkSections.push(lines.join("\n"));
	}

	// Each path renders its triplets, then its combined context — the SDK's
	// `buildString` layout. This used to print the combined context INSTEAD of
	// the triplets whenever one was present, and the server now puts a summary
	// label there ("Graph summary cluster 1 — 80 of 80 ranked facts …"), so the
	// output announced 80 facts and showed none of them.
	const entityPathLines: string[] = [];
	const rawPaths: ScoredPath[] = graphCtx.queryPaths ?? [];
	for (let i = 0; i < rawPaths.length; i++) {
		const path = rawPaths[i]!;
		const triplets = (path.triplets ?? []) as PathTriplet[];
		const combined = path.combinedContext?.trim();
		if (triplets.length === 0 && !combined) continue;
		const score = path.relevancyScore != null ? ` (score: ${path.relevancyScore.toFixed(2)})` : "";
		entityPathLines.push(`Path ${i + 1}${score}`);
		for (const triplet of triplets) entityPathLines.push(formatTriplet(triplet));

		if (combined) entityPathLines.push(oneLine(triplets.length > 0 ? `  Combined: ${combined}` : `  ${combined}`));
	}

	const temporalLines = formatTemporal(response);
	const contextHead = `=== CONTEXT ===\n${stored.note}\n`;

	const output: string[] = [];

	if (entityPathLines.length > 0) {
		output.push("=== ENTITY PATHS ===");
		output.push(entityPathLines.join("\n"));
		output.push("");
	}

	if (temporalLines.length > 0) {
		output.push("=== DATED FACTS ===");
		output.push(temporalLines.join("\n"));
		output.push("");
	}

	if (chunkSections.length > 0) {
		output.push(contextHead + chunkSections.join("\n\n---\n\n"));
	}

	const text = output.join("\n");
	const budget = opts?.maxTotalChars;
	if (budget != null && text.length > budget) {
		// A per-chunk cap does not bound the whole: fifty capped chunks still add
		// up. The total ceiling is the one that actually protects the caller.
		//
		// Cut at a CHUNK boundary, not mid-string. Slicing the joined text can
		// sever a chunk header, leaving a partial `[id: …]` the caller might try
		// to use, and it silently removes whole sections the "Found N" header is
		// still counting. Dropping whole chunks and saying how many were dropped
		// keeps the header and the body describing the same thing.
		// The prefix needs its own ceiling, not just a place in the accounting: a
		// graph-heavy result can produce entity paths that exceed the whole budget
		// on their own, and then no amount of dropping chunks brings the total
		// under it. Half the budget leaves room for the chunks the caller asked
		// for.
		const headBudget = Math.floor(budget / 2);
		// Both prefix sections share that half, dated facts first: a temporal
		// query's answer usually IS one of them, while graph lines are supporting.
		let head = "";
		let headUsed = 0;
		for (const [label, sectionLines] of [
			["DATED FACTS", temporalLines],
			["ENTITY PATHS", entityPathLines],
		] as const) {
			if (sectionLines.length === 0) continue;
			const header = `=== ${label} ===\n`;
			headUsed += header.length + 1;
			const keptLines: string[] = [];
			for (const line of sectionLines) {
				if (headUsed + line.length + 1 > headBudget) break;
				keptLines.push(line);
				headUsed += line.length + 1;
			}
			const droppedLines = sectionLines.length - keptLines.length;
			const section =
				`${header}${keptLines.join("\n")}` +
				(droppedLines > 0 ? `\n[${droppedLines} more line(s) omitted]` : "") +
				"\n\n";
			// Budgeted dated-facts-first, but printed in the unbudgeted order.
			head = label === "ENTITY PATHS" ? section + head : head + section;
		}
		const kept: string[] = [];
		// The prefix and the framing count against the ceiling too. Budgeting only
		// the chunk sections let a graph-heavy result exceed the documented limit
		// by however large its entity paths happened to be.
		let used = head.length + contextHead.length + TRUNCATION_NOTE_ALLOWANCE;
		const separator = "\n\n---\n\n";
		for (const section of chunkSections) {
			const cost = section.length + (kept.length > 0 ? separator.length : 0);
			if (used + cost > budget) break;
			kept.push(section);
			used += cost;
		}
		const dropped = chunkSections.length - kept.length;
		return {
			text:
				`${head}${contextHead}${kept.join(separator)}\n\n` +
				`[response truncated: showing ${kept.length} of ${chunkSections.length} chunks. ` +
				`${dropped} omitted to stay within ${budget} characters. Narrow the query, lower ` +
				`max_results, or fetch a specific source with hydradb_inspect.]`,
			shown: kept.length,
		};
	}
	return { text, shown: chunkSections.length };
}
