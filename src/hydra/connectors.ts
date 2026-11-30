/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-conditional-empty-object-spread -- Generated SDK payloads and validated connector metadata use dynamic JSON at this boundary; every response is parsed before it leaves the wrapper. */
import type { HydraDBClient } from "@hydradb/sdk";
import { z } from "zod";

import type { RequestOptions } from "./client.js";
import { unwrap } from "./envelope.js";
import { translateError } from "./errors.js";

const nonEmpty = z.string().trim().min(1);

/** A destination name, trimmed once here; blank means none, so callers never re-trim. */
const destination = z.string().optional().transform((value) => value?.trim() || undefined);

function withWireAliases<Shape extends z.ZodRawShape>(shape: Shape) {
	return z.preprocess((value) => {
		const parsed = z.record(z.unknown()).safeParse(value);
		if (!parsed.success) return value;

		const record = parsed.data;
		const normalized = { ...record };
		for (const key of Object.keys(shape)) {
			const wireKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
			if (!Object.prototype.hasOwnProperty.call(record, key) && Object.prototype.hasOwnProperty.call(record, wireKey)) {
				normalized[key] = record[wireKey];
			}
		}
		return normalized;
	}, z.object(shape));
}

const providerCatalogEntrySchema = z.object({
	provider: nonEmpty,
	category: z.string().optional(),
	isAlpha: z.boolean().optional(),
	isBeta: z.boolean().optional(),
	moveitSupport: z.boolean().optional(),
	rank: z.number().nullable().optional(),
	supported: z.boolean().optional(),
	webhookSupport: z.boolean().optional(),
});

const providerCatalogSchema = z.object({ providers: z.array(providerCatalogEntrySchema) });

const providerDetailSchema = z.object({
	provider: nonEmpty,
	connectorType: nonEmpty,
	credentialSchema: z.record(z.unknown()).optional(),
	filterableFields: z.array(z.unknown()),
	indexedObjectTypes: z.array(z.string()),
	searchableFields: z.array(z.unknown()),
	setupGuide: z.array(z.string()).optional(),
	tokenScopes: z.array(z.unknown()).optional(),
	tokenScopesNote: z.string().optional(),
});

const connectorSchema = z.object({
	activeResourceCount: z.number().optional(),
	authType: z.string().optional(),
	collection: destination,
	connectorId: nonEmpty,
	customInstructions: z.string().optional(),
	database: destination,
	documentsDispatched: z.number().optional(),
	firstDataDispatchedAt: z.string().optional(),
	lastAttemptedSyncAt: z.string().optional(),
	lastError: z.string().optional(),
	lastSuccessfulSyncAt: z.string().optional(),
	lifecycle: z.string().optional(),
	name: z.string().optional(),
	needsReauth: z.boolean().optional(),
	needsReauthAt: z.string().optional(),
	needsReauthReason: z.string().optional(),
	nextSyncAt: z.string().optional(),
	paused: z.boolean().optional(),
	pausedAt: z.string().optional(),
	pausedReason: z.string().nullable().optional(),
	paused_reason: z.string().nullable().optional(),
	provider: z.string().optional(),
	providerAccountScope: z.string().optional(),
	resourcesPendingFirstSync: z.number().optional(),
	status: z.string().optional(),
	syncBlocked: z.boolean().optional(),
	syncBlockedAt: z.string().optional(),
	syncBlockedReason: z.string().optional(),
	syncIntervalSeconds: z.number().optional(),
	syncStatus: z.string().optional(),
});

const planCapSchema = z.object({
	message: z.string().optional(),
	meter: z.string().optional(),
	plan: z.string().optional(),
});

const healthCountFields = {
	resourcesFailing: z.number().int().nonnegative().optional(),
	resourcesRetrying: z.number().int().nonnegative().optional(),
};

const healthCountsSchema = withWireAliases(healthCountFields);

const connectorListSchema = withWireAliases({
	connectors: z.array(connectorSchema),
	health: z.record(z.string()).optional(),
	healthCounts: z.record(healthCountsSchema).optional(),
	connectorLimit: z
		.object({
			count: z.number().optional(),
			limit: z.number().optional(),
			message: z.string().optional(),
			plan: z.string().optional(),
		})
		.optional(),
	planCap: planCapSchema.optional(),
});

const statusResourceSchema = withWireAliases({
	aclWarning: z.string().optional(),
	aclWarningAt: z.string().optional(),
	action: z.string().optional(),
	backfillError: z.string().optional(),
	backfillErrorAt: z.string().optional(),
	backfillLastError: z.string().optional(),
	backfillNextChunkAt: z.string().optional(),
	backfillOldest: z.string().optional(),
	backfillRetrying: z.boolean().optional(),
	backfillStatus: z.string().optional(),
	checkedAt: z.string().optional(),
	consecutiveFailures: z.number().int().nonnegative().optional(),
	displayName: z.string().optional(),
	failingSince: z.string().optional(),
	httpStatus: z.number().optional(),
	lastProgressAt: z.string().optional(),
	lastRowCount: z.number().optional(),
	lastSuccessfulSyncAt: z.string().optional(),
	message: z.string().optional(),
	nextAttemptAt: z.string().optional(),
	pageAclWarning: z.string().optional(),
	pageAclWarningAt: z.string().optional(),
	resourceId: z.string().optional(),
	retryable: z.boolean().optional(),
	status: z.string().optional(),
	syncBlocked: z.boolean().optional(),
	syncBlockedAt: z.string().optional(),
	syncBlockedReason: z.string().optional(),
	syncState: z.string().optional(),
});

const connectorStatusSchema = withWireAliases({
	...healthCountFields,
	connectorId: nonEmpty,
	error: z
		.object({
			action: z.string().optional(),
			code: z.string().optional(),
			detectedAt: z.string().optional(),
			message: z.string().optional(),
			retryable: z.boolean().optional(),
		})
		.nullable()
		.optional(),
	lastAttemptedSyncAt: z.string().optional(),
	lastSuccessfulSyncAt: z.string().optional(),
	lifecycle: z.string().optional(),
	nextSyncAt: z.string().optional(),
	planCap: planCapSchema.optional(),
	provider: z.string().optional(),
	resources: z.array(statusResourceSchema),
	status: z.string().optional(),
	syncStatus: z.string().optional(),
});

const discoveredResourceSchema = z.object({
	id: nonEmpty,
	metadata: z.record(z.unknown()).optional(),
	name: z.string(),
	resourceType: nonEmpty,
});

const discoverSchema = z.object({
	provider: nonEmpty,
	resources: z.array(discoveredResourceSchema),
	hasMore: z.boolean().optional(),
	nextCursor: z.string().optional(),
});

const configuredResourceSchema = z.object({
	acl: z.array(z.string()).optional(),
	aclWarning: z.string().optional(),
	aclWarningAt: z.string().optional(),
	additionalMetadata: z.record(z.unknown()).optional(),
	backfillError: z.string().optional(),
	backfillErrorAt: z.string().optional(),
	backfillOldest: z.string().optional(),
	collectionOverride: destination,
	connectorId: z.string().optional(),
	customInstructions: z.string().optional(),
	databaseOverride: destination,
	displayName: z.string().optional(),
	filters: z.record(z.unknown()).optional(),
	metadata: z.record(z.unknown()).optional(),
	pageAclWarning: z.string().optional(),
	pageAclWarningAt: z.string().optional(),
	providerCursor: z.string().optional(),
	resourceId: nonEmpty,
	resourceType: z.string().optional(),
	status: z.string().optional(),
	syncBlocked: z.boolean().optional(),
	syncBlockedAt: z.string().optional(),
	syncBlockedReason: z.string().optional(),
});

const resourcesSchema = z.object({ resources: z.array(configuredResourceSchema) });

const connectorUpdateSchema = z.object({
	connectorId: nonEmpty,
	customInstructionsUpdated: z.boolean().optional(),
	maxSyncIntervalSeconds: z.number().optional(),
	minSyncIntervalSeconds: z.number().optional(),
	nextSyncAt: z.string().optional(),
	syncIntervalSeconds: z.number().optional(),
});

const connectorDeleteSchema = z.object({
	connectorId: nonEmpty,
	deleted: z.boolean().optional(),
});

// The API always names the sync workflow; the run id is empty when the
// request joined a cycle already running.
const connectorSyncSchema = z.object({
	runId: z.string().optional(),
	workflowId: nonEmpty,
});

const connectorPauseSchema = z.object({
	connectorId: nonEmpty,
	paused: z.boolean().optional(),
	pausedAt: z.string().optional(),
});

const configureSchema = z.object({
	connectorId: nonEmpty,
	configured: z.number().optional(),
	backfill: z.boolean().optional(),
	firstSyncAt: z.string().optional(),
	message: z.string().optional(),
	warnings: z.array(z.string()).optional(),
	unverified: z.array(z.string()).optional(),
	meta: z
		.object({
			deprecation: z
				.array(
					z.object({
						deprecated: z.boolean().optional(),
						deprecatedField: z.string().optional(),
						deprecatedSince: z.string().optional(),
						message: z.string().optional(),
						preferredField: z.string().optional(),
					}),
				)
				.optional(),
		})
		.optional(),
});

const resourceUpdateSchema = z.object({
	connectorId: nonEmpty,
	resourceId: nonEmpty,
	acl: z.array(z.string()).optional(),
	customInstructions: z.string().optional(),
	customInstructionsUpdated: z.boolean().optional(),
});

const resourceDeleteSchema = z.object({
	connectorId: nonEmpty,
	resourceId: nonEmpty,
	deleted: z.boolean().optional(),
});

export interface ConnectorUpdateRequest {
	connectorId: string;
	customInstructions?: string;
	syncIntervalSeconds?: number;
}

export interface ConnectorResourceMapping {
	resourceId: string;
	resourceType?: string;
	name?: string;
	acl?: string[];
	additionalMetadata?: Record<string, unknown>;
	collection?: string;
	customInstructions?: string;
	database?: string;
	metadata?: Record<string, unknown>;
	syncMode?: "rescan" | "new_only";
}

/** One call adds every listed resource and starts syncing them (POST /connectors/{id}/configure). */
export interface ConnectorResourceAddRequest {
	connectorId: string;
	resources: ConnectorResourceMapping[];
	fullVisibilityRoles?: string[];
	lookbackDays?: number;
	tableConfigs?: {
		changeHistory?: string;
		replicationKey?: string;
		table?: string;
	}[];
}

export interface ConnectorResourceUpdateRequest {
	connectorId: string;
	resourceId: string;
	acl?: string[];
	customInstructions?: string;
}

export type ConnectorUpdateResponse = z.infer<typeof connectorUpdateSchema>;

export type ConnectorDeleteResponse = z.infer<typeof connectorDeleteSchema>;

export type ConnectorSyncResponse = z.infer<typeof connectorSyncSchema>;

export type ConnectorPauseResponse = z.infer<typeof connectorPauseSchema>;

export type ConnectorResumeResponse = z.infer<typeof connectorPauseSchema>;

export type ConnectorResourceAddResponse = z.infer<typeof configureSchema>;

export type ConnectorResourceUpdateResponse = z.infer<
	typeof resourceUpdateSchema
>;

export type ConnectorResourceDeleteResponse = z.infer<
	typeof resourceDeleteSchema
>;

export type ConnectorProviderCatalog = z.infer<typeof providerCatalogSchema>;

export type ConnectorProviderDetail = z.infer<typeof providerDetailSchema>;

export type ConnectorView = z.infer<typeof connectorSchema>;

export type ConnectorList = z.infer<typeof connectorListSchema>;

export type ConnectorStatus = z.infer<typeof connectorStatusSchema>;

export type DiscoveredConnectorResources = z.infer<typeof discoverSchema>;

export type ConnectorResource = z.infer<typeof configuredResourceSchema>;

export type ConnectorResources = z.infer<typeof resourcesSchema>;

export interface ConnectorListParams {
	provider?: string;
	includeHealth?: boolean;
}

export interface ConnectorDiscoverParams {
	connectorId: string;
	cursor?: string;
	limit?: number;
}

function requestOptions(opts?: RequestOptions): { abortSignal?: AbortSignal } | undefined {
	return opts?.signal ? { abortSignal: opts.signal } : undefined;
}

function parse<Schema extends z.ZodTypeAny>(
	schema: Schema,
	label: string,
	value: unknown,
): z.output<Schema> {
	const parsed = schema.safeParse(unwrap<unknown>(value));

	if (!parsed.success) {
		throw new Error(`Invalid successful ${label} response: ${parsed.error.message}`);
	}

	return parsed.data;
}

/** Hand-owned wrapper for the public connector API. */
export class ConnectorsResource {
	constructor(private readonly sdk: HydraDBClient) {}

	private async call<Schema extends z.ZodTypeAny>(
		path: string,
		run: () => Promise<unknown>,
		schema: Schema,
		label: string,
	): Promise<z.output<Schema>> {
		try {
			return parse(schema, label, await run());
		} catch (error) {
			throw translateError(path, error);
		}
	}

	async listProviders(opts?: RequestOptions): Promise<ConnectorProviderCatalog> {
		return this.call(
			"/connectors/providers",
			() => this.sdk.listProviders({}, requestOptions(opts)),
			providerCatalogSchema,
			"connector provider list",
		);
	}

	async inspectProvider(provider: string, opts?: RequestOptions): Promise<ConnectorProviderDetail> {
		return this.call(
			"/connectors/providers",
			() => this.sdk.listProviders({ id: provider }, requestOptions(opts)),
			providerDetailSchema,
			"connector provider",
		);
	}

	async list(params: ConnectorListParams = {}, opts?: RequestOptions): Promise<ConnectorList> {
		return this.call(
			"/connectors",
			() =>
				this.sdk.connectors.list(
					{
						...(params.provider ? { provider: params.provider } : {}),
						...(params.includeHealth ? { include: "health" } : {}),
					},
					requestOptions(opts),
				),
			connectorListSchema,
			"connector list",
		);
	}

	async inspect(id: string, opts?: RequestOptions): Promise<ConnectorView> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}`,
			() => this.sdk.connectors.get({ id }, requestOptions(opts)),
			connectorSchema,
			"connector inspect",
		);
	}

	async health(id: string, opts?: RequestOptions): Promise<ConnectorStatus> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}/status`,
			() => this.sdk.connectors.status({ id }, requestOptions(opts)),
			connectorStatusSchema,
			"connector health",
		);
	}

	async discover(
		params: ConnectorDiscoverParams,
		opts?: RequestOptions,
	): Promise<DiscoveredConnectorResources> {
		return this.call(
			`/connectors/${encodeURIComponent(params.connectorId)}/discover`,
			() =>
				this.sdk.connectors.discover(
					{
						id: params.connectorId,
						...(params.cursor ? { cursor: params.cursor } : {}),
						...(params.limit != null ? { limit: params.limit } : {}),
					},
					requestOptions(opts),
				),
			discoverSchema,
			"connector discovery",
		);
	}

	async listResources(id: string, opts?: RequestOptions): Promise<ConnectorResources> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}/resources`,
			() => this.sdk.connectors.listResources({ id }, requestOptions(opts)),
			resourcesSchema,
			"connector resources",
		);
	}

	async update(
		params: ConnectorUpdateRequest,
		opts?: RequestOptions,
	): Promise<ConnectorUpdateResponse> {
		const { connectorId, customInstructions, syncIntervalSeconds } = params;

		return this.call(
			`/connectors/${encodeURIComponent(connectorId)}`,
			() =>
				this.sdk.connectors.update(
					{
						id: connectorId,
						...(customInstructions !== undefined ? { customInstructions } : {}),
						...(syncIntervalSeconds !== undefined
							? { syncIntervalSeconds }
							: {}),
					},
					requestOptions(opts),
				),
			connectorUpdateSchema,
			"connector update",
		);
	}

	async delete(
		id: string,
		opts?: RequestOptions,
	): Promise<ConnectorDeleteResponse> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}`,
			() => this.sdk.connectors.delete({ id }, requestOptions(opts)),
			connectorDeleteSchema,
			"connector delete",
		);
	}

	async sync(
		id: string,
		opts?: RequestOptions,
	): Promise<ConnectorSyncResponse> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}/sync`,
			() => this.sdk.connectors.sync({ id }, requestOptions(opts)),
			connectorSyncSchema,
			"connector sync",
		);
	}

	async pause(
		id: string,
		opts?: RequestOptions,
	): Promise<ConnectorPauseResponse> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}/pause`,
			() => this.sdk.connectors.pause({ id }, requestOptions(opts)),
			connectorPauseSchema,
			"connector pause",
		);
	}

	async resume(
		id: string,
		opts?: RequestOptions,
	): Promise<ConnectorPauseResponse> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}/resume`,
			() => this.sdk.connectors.resume({ id }, requestOptions(opts)),
			connectorPauseSchema,
			"connector resume",
		);
	}

	async addResources(
		params: ConnectorResourceAddRequest,
		opts?: RequestOptions,
	): Promise<ConnectorResourceAddResponse> {
		const { connectorId, ...body } = params;

		return this.call(
			`/connectors/${encodeURIComponent(connectorId)}/configure`,
			() =>
				this.sdk.connectors.configure(
					{ ...body, id: connectorId },
					requestOptions(opts),
				),
			configureSchema,
			"connector resource add",
		);
	}

	async updateResource(
		params: ConnectorResourceUpdateRequest,
		opts?: RequestOptions,
	): Promise<ConnectorResourceUpdateResponse> {
		const { connectorId, ...body } = params;

		return this.call(
			`/connectors/${encodeURIComponent(connectorId)}/resources/${encodeURIComponent(params.resourceId)}`,
			() =>
				this.sdk.connectors.updateResourceAcl(
					{ ...body, id: connectorId },
					requestOptions(opts),
				),
			resourceUpdateSchema,
			"connector resource update",
		);
	}

	async deleteResource(
		id: string,
		resourceId: string,
		opts?: RequestOptions,
	): Promise<ConnectorResourceDeleteResponse> {
		return this.call(
			`/connectors/${encodeURIComponent(id)}/resources/${encodeURIComponent(resourceId)}`,
			() =>
				this.sdk.connectors.deleteResource(
					{ id, resourceId },
					requestOptions(opts),
				),
			resourceDeleteSchema,
			"connector resource delete",
		);
	}
}
