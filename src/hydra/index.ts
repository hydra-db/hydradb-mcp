/**
 * The hand-owned HydraDB wrapper. This module is the ONLY place that imports
 * `@hydradb/sdk`; everything else in the server talks to `HydraDB` here.
 *
 * It is intentionally self-contained so the same pattern can be ported to the
 * other client repos (per CONTRACT.md).
 */

export {
	HydraDB,
	ContextResource,
	DatabasesResource,
	FeedbackResource,
	DEFAULT_TIMEOUT_SECONDS,
	DEFAULT_MAX_RETRIES,
	hasEntries,
	tableAnswer,
} from "./client.js";

export type {
	HydraConfig,
	ContextKind,
	RequestOptions,
	QueryKind,
	ConversationTurn,
	QueryParams,
	AppKnowledgeItem,
	AppKnowledgeKind,
	IngestGraph,
	IngestItem,
	IngestParams,
	IngestDocument,
	UpdateContextParams,
	ListParams,
	MetadataFilter,
	MetadataFilterValue,
	InspectParams,
	IngestionStatusParams,
	RelationsParams,
	SubgraphParams,
	SubgraphMember,
	SubgraphResult,
	DeleteParams,
	CreateDatabaseParams,
	DeleteCollectionParams,
	FeedbackParams,
	FeedbackResult,
	FeedbackRating,
	FeedbackSource,
	FeedbackGroundTruth,
} from "./client.js";

export { GraphResource } from "./graph.js";

export { ConnectorsResource } from "./connectors.js";

export type {
	ConnectorUpdateRequest,
	ConnectorResourceAddRequest,
	ConnectorResourceUpdateRequest,
	ConnectorUpdateResponse,
	ConnectorDeleteResponse,
	ConnectorSyncResponse,
	ConnectorPauseResponse,
	ConnectorResumeResponse,
	ConnectorResourceMapping,
	ConnectorResourceAddResponse,
	ConnectorResourceUpdateResponse,
	ConnectorResourceDeleteResponse,
	ConnectorDiscoverParams,
	ConnectorListParams,
	ConnectorList,
	ConnectorProviderCatalog,
	ConnectorProviderDetail,
	ConnectorResource,
	ConnectorResources,
	ConnectorStatus,
	ConnectorView,
	DiscoveredConnectorResources,
} from "./connectors.js";

export type {
	GraphConfig,
	GraphQueryParams,
	GraphScopeParams,
	GraphRow,
} from "./graph.js";

export { billingRefusal, HydraWrapperError, RefusalEnvelope, responseError, scrub, translateError } from "./errors.js";

export {
	assertCollectionAllowed,
	assertDatabaseAllowed,
	DatabaseNotAllowedError,
	NoDatabaseError,
	requireDatabase,
	ScopeNotAllowedError,
} from "./client.js";

export { unwrap } from "./envelope.js";

export { DEFAULT_BASE_URL, apiKeyId, newRawTransport, sendRaw, traceApiCalls } from "./transport.js";

export { DeadlineExceeded, markDeadline, parseRetryAfter, withRetries } from "./retry.js";

export type { CallBudget, RetrySafety } from "./retry.js";

export type { ApiAccount, ApiTrace, RawTransport } from "./transport.js";
