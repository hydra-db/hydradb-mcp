/**
 * Tool-call analytics for PostHog MCP Analytics.
 *
 * One `$mcp_tool_call` event per finished tool call, in the shape PostHog
 * documents for servers without its SDK
 * (https://posthog.com/docs/mcp-analytics/installation/other-languages).
 * The MCP Analytics views read those events whatever library sent them.
 *
 * Not `@posthog/mcp`: its `instrument()` sends tool arguments
 * (`$mcp_parameters`), results (`$mcp_response`) and error text by default,
 * adds `context`, `llm_model` and `conversation_id` arguments to every tool
 * schema, and appends text to tool results. It also needs Node 20.20+, and
 * this package supports Node 18.
 *
 * What goes out is only what {@link TELEMETRY_PROPERTIES} lists: the tool
 * name, the timing, a bounded failure class, the server and client versions,
 * and on the hosted server a one-way hash of the API key. Never an argument
 * value, query text, content, a result, an error message, a key or a
 * database name.
 *
 * Sending never touches the tool call: capture only queues the event; a
 * timer sends the queue in the background, each send has a short timeout, and
 * every failure is dropped with a DEBUG line on stderr. stdout is never used,
 * because on stdio it is the JSON-RPC channel.
 */

import { createHash, randomBytes } from "node:crypto";

import type { EnvSource } from "./config.js";
import { logger } from "./logger.js";
import { SERVER_VERSION } from "./version.js";

export const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";

export type TelemetryTransport = "stdio" | "http";

type AppEnv = "production" | "staging" | "development" | "preview" | "customer_hosted";

const PRODUCTION_ISSUER = "https://dashboard.hydradb.com";

export interface TelemetryConfig {
	token: string;
	host: string;
	transport: TelemetryTransport;
	appEnv: AppEnv;
}

/** One finished tool call. No field may hold an argument, a result or error text. */
export interface ToolCall {
	tool: string;
	/** Epoch milliseconds when the call started. */
	startedAt: number;
	durationMs: number;
	/** Set only when the call failed: a low-cardinality class, never a message. */
	errorType?: string;
	/** The HTTP status HydraDB answered a failed call with. */
	errorStatus?: number;
	clientName?: string;
	clientVersion?: string;
	protocolVersion?: string;
	userAgent?: string;
}

/** Every property an event can carry. A test fails if an event has any other. */
export const TELEMETRY_PROPERTIES = [
	"$mcp_source",
	"$session_id",
	"$mcp_server_name",
	"$mcp_server_version",
	"$mcp_tool_name",
	"$mcp_resource_name",
	"$mcp_is_error",
	"$mcp_duration_ms",
	"$mcp_error_type",
	"$mcp_error_status",
	"$mcp_client_name",
	"$mcp_client_version",
	"$mcp_protocol_version",
	"$lib",
	"$lib_version",
	"$geoip_disable",
	"hydradb_transport",
	"app_env",
] as const;

type PropertyName = (typeof TELEMETRY_PROPERTIES)[number];

type EventProperties = Partial<Record<PropertyName, string | number | boolean>>;

export interface CaptureEvent {
	event: "$mcp_tool_call";
	uuid: string;
	distinct_id: string;
	timestamp: string;
	session_id: string;
	options: { process_person_profile: false };
	properties: EventProperties;
}

const SERVER_NAME = "hydradb-mcp";

const FLUSH_AT = 20;

const FLUSH_INTERVAL_MS = 10_000;

const MAX_QUEUE = 1_000;

const MAX_BATCH = 100;

const MAX_SENDS = 2;

const SEND_TIMEOUT_MS = 3_000;

const SHUTDOWN_TIMEOUT_MS = 2_000;

/** PostHog's rule for one-client connections: a new session after 30 idle minutes. */
const SESSION_IDLE_MS = 30 * 60_000;

const ON = new Set(["1", "true", "on", "yes"]);

const OFF = new Set(["0", "false", "off", "no"]);

/**
 * Whether analytics are on, and where they go.
 *
 * - `HYDRADB_TELEMETRY=0` (or `DO_NOT_TRACK=1`) turns them off everywhere.
 * - stdio (a user's own machine): off unless `HYDRADB_TELEMETRY=1` AND
 *   `POSTHOG_PROJECT_TOKEN` are both set. A token alone, perhaps left in the
 *   shell for another app, never turns it on.
 * - HTTP uses the environment-specific HydraDB project key.
 */
export function resolveTelemetryConfig(
	env: EnvSource,
	transport: TelemetryTransport,
): TelemetryConfig | undefined {
	const choice = env.HYDRADB_TELEMETRY?.trim().toLowerCase() ?? "";

	if (OFF.has(choice) || env.DO_NOT_TRACK?.trim() === "1") return undefined;

	if (transport === "stdio" && !ON.has(choice)) return undefined;

	const appEnv = getAppEnv(env, transport);

	if (transport === "http" && appEnv === "customer_hosted") return undefined;
	const productionKey = env.POSTHOG_KEY_PROD?.trim();
	const stagingKey = env.POSTHOG_KEY_STAGING?.trim();

	const token = transport === "stdio" ? env.POSTHOG_PROJECT_TOKEN?.trim()
		: appEnv === "production" ? productionKey
		: stagingKey === productionKey ? undefined : stagingKey;

	if (!token) {
		if (ON.has(choice)) logger.warn("HYDRADB_TELEMETRY is on but no PostHog project key is configured");
		return undefined;
	}

	const host = (env.POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST).replace(/\/+$/, "");

	let url: URL;

	try {
		url = new URL(host);
	} catch {
		logger.warn("POSTHOG_HOST is not a URL; telemetry stays off");

		return undefined;
	}

	const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";

	// The token rides in a header; plain HTTP is only for a local test endpoint.
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
		logger.warn("POSTHOG_HOST must be an https URL; telemetry stays off");

		return undefined;
	}

	return { token, host, transport, appEnv };
}

function getAppEnv(env: EnvSource, transport: TelemetryTransport): AppEnv {
	if (transport === "stdio" || env.APP_ENV === "customer_hosted") return "customer_hosted";

	if (env.APP_ENV === "preview" || env.APP_ENV === "development") return env.APP_ENV;

	if (env.APP_ENV === "production" && env.NODE_ENV === "production"
		&& env.HYDRADB_OAUTH_ISSUER?.trim().replace(/\/$/, "") === PRODUCTION_ISSUER) return "production";

	return "staging";
}

const CLIENT_NAMES = new Set([
	"chatgpt", "claude", "claude-code", "codex", "cursor", "github-copilot", "mcp-inspector", "windsurf",
]);

function clientFamily(call: ToolCall): string | undefined {
	const name = call.clientName?.trim().toLowerCase() ?? call.userAgent?.toLowerCase().split(/[ /]/, 1)[0];

	return name && CLIENT_NAMES.has(name) ? name : undefined;
}

function clientVersion(value: string | undefined): string | undefined {
	return value && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value) ? value : undefined;
}

function protocolVersion(value: string | undefined): string | undefined {
	return value && /^20\d\d-\d\d-\d\d$/.test(value) ? value : undefined;
}

/** A UUIDv7, which PostHog asks for: the time in the first 48 bits, then random. */
export function uuidv7(now = Date.now()): string {
	const bytes = randomBytes(16);

	bytes.writeUIntBE(now, 0, 6);
	bytes[6] = (bytes[6] & 0x0f) | 0x70;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;

	const hex = bytes.toString("hex");

	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The pseudonymous caller id on the hosted server: a one-way hash of the
 * whole credential. Not of its public id: anyone who knows a key's public id
 * could send it with a wrong secret and have their calls counted as that key.
 */
export function keyHash(credential: string): string {
	return `key_${createHash("sha256").update(`hydradb-mcp:${credential}`).digest("hex").slice(0, 32)}`;
}

export class Telemetry {
	private queue: CaptureEvent[] = [];

	private dropped = 0;

	private readonly sends = new Set<Promise<void>>();

	private session: { id: string; lastEnd: number } | undefined;

	private readonly timer: ReturnType<typeof setInterval>;

	constructor(
		private readonly config: TelemetryConfig,
		private readonly send: typeof fetch = fetch,
	) {
		this.timer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
		// Never keep the process alive for analytics.
		this.timer.unref();
	}

	/**
	 * Queue one event. Synchronous, never throws, never waits on the network.
	 * `credential` is the caller's API key on the hosted server; only its hash is kept.
	 */
	captureToolCall(call: ToolCall, credential?: string): void {
		try {
			if (this.queue.length >= MAX_QUEUE) {
				this.dropped++;

				return;
			}

			this.queue.push(this.toEvent(call, credential));

			if (this.queue.length >= FLUSH_AT) void this.flush();
		} catch (error) {
			logger.debug("telemetry: event not queued", { error: error instanceof Error ? error.name : "unknown" });
		}
	}

	/** Send what is queued. Resolves when those sends end; never rejects. */
	flush(): Promise<void> {
		while (this.queue.length > 0 && this.sends.size < MAX_SENDS) {
			const batch = this.queue.splice(0, MAX_BATCH);
			const sending = this.post(batch).finally(() => this.sends.delete(sending));

			this.sends.add(sending);
		}

		if (this.dropped > 0) {
			logger.debug("telemetry: queue full, events dropped", { dropped: this.dropped });
			this.dropped = 0;
		}

		return Promise.all(this.sends).then(() => undefined);
	}

	/** Stop the timer and send what is left, for at most `timeoutMs`. */
	async shutdown(timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<void> {
		clearInterval(this.timer);

		let expired = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const gaveUp = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				expired = true;
				resolve();
			}, timeoutMs);

			timer.unref();
		});

		// A full queue needs more than one flush: keep going until it is empty or time is up.
		const drain = async () => {
			do await this.flush();
			while (this.queue.length > 0 && !expired);
		};

		await Promise.race([drain(), gaveUp]);
		clearTimeout(timer);
	}

	/** Test-only: what is waiting to be sent. */
	pending(): readonly CaptureEvent[] {
		return this.queue;
	}

	private sessionFor(call: ToolCall): string {
		// Stateless HTTP has no id that spans a client's requests: each call is its own session.
		if (this.config.transport === "http") return `ses_${uuidv7(call.startedAt)}`;

		const end = call.startedAt + call.durationMs;

		if (!this.session || call.startedAt - this.session.lastEnd >= SESSION_IDLE_MS) {
			this.session = { id: `ses_${uuidv7(call.startedAt)}`, lastEnd: end };
		} else {
			this.session.lastEnd = Math.max(this.session.lastEnd, end);
		}

		return this.session.id;
	}

	private toEvent(call: ToolCall, credential: string | undefined): CaptureEvent {
		const sessionId = this.sessionFor(call);
		const failed = call.errorType != null;

		const properties: EventProperties = {
			$mcp_source: "posthog_mcp_analytics",
			$session_id: sessionId,
			$mcp_server_name: SERVER_NAME,
			$mcp_server_version: SERVER_VERSION,
			$mcp_tool_name: call.tool,
			$mcp_resource_name: call.tool,
			$mcp_is_error: failed,
			$mcp_duration_ms: Math.max(0, Math.round(call.durationMs)),
			$lib: SERVER_NAME,
			$lib_version: SERVER_VERSION,
			// No GeoIP lookup on the sender's address (on stdio, the user's machine).
			$geoip_disable: true,
			hydradb_transport: this.config.transport,
			app_env: this.config.appEnv,
		};

		const optional: [PropertyName, string | number | undefined][] = [
			["$mcp_error_type", failed ? call.errorType : undefined],
			["$mcp_error_status", failed ? call.errorStatus : undefined],
			["$mcp_client_name", clientFamily(call)],
			["$mcp_client_version", clientVersion(call.clientVersion)],
			["$mcp_protocol_version", protocolVersion(call.protocolVersion)],
		];

		for (const [name, value] of optional) {
			if (value != null) properties[name] = value;
		}

		return {
			event: "$mcp_tool_call",
			uuid: uuidv7(call.startedAt),
			distinct_id: credential != null ? keyHash(credential) : sessionId,
			timestamp: new Date(call.startedAt).toISOString(),
			session_id: sessionId,
			// No person profiles: the id is a session or a key hash, not a person.
			options: { process_person_profile: false },
			properties,
		};
	}

	/** One capture-v1 request (https://posthog.com/docs/api/capture-v1). Never rejects. */
	private async post(batch: CaptureEvent[]): Promise<void> {
		const now = new Date().toISOString();

		try {
			const response = await this.send(`${this.config.host}/i/v1/analytics/events`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${this.config.token}`,
					"Content-Type": "application/json",
					"User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`,
					"PostHog-Sdk-Info": `${SERVER_NAME}/${SERVER_VERSION}`,
					"PostHog-Request-Id": uuidv7(),
					"PostHog-Attempt": "1",
					"PostHog-Request-Timestamp": now,
				},
				body: JSON.stringify({ created_at: now, batch }),
				signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
			});

			// Drain the body so the connection is released.
			await response.arrayBuffer().catch(() => undefined);

			if (!response.ok) logger.debug("telemetry: PostHog refused a batch", { status: response.status, events: batch.length });
		} catch (error) {
			logger.debug("telemetry: send failed", { error: error instanceof Error ? error.name : "unknown", events: batch.length });
		}
	}
}

/** The process's telemetry, or undefined when it is off. */
export function createTelemetry(env: EnvSource, transport: TelemetryTransport): Telemetry | undefined {
	const config = resolveTelemetryConfig(env, transport);

	return config ? new Telemetry(config) : undefined;
}
