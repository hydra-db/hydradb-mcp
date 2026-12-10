/**
 * The analytics sanitizer every HydraDB runtime shares (ENG-6009). Same rules
 * and test vectors as the dashboard's `sanitizeAnalytics.ts`.
 *
 * At any depth, a property whose name is a credential name (ignoring case and
 * punctuation) is dropped. A URL keeps its origin and path and only its utm_*
 * parameters; credentials and the fragment go.
 */

export type AnalyticsValue = string | number | boolean | null | AnalyticsValue[] | AnalyticsProperties;

export interface AnalyticsProperties {
	[name: string]: AnalyticsValue | undefined;
}

const PRIVATE_FIELDS = new Set([
	"token", "apikey", "xapikey", "authorization", "proxyauthorization", "password", "secret",
	"accesstoken", "refreshtoken", "idtoken", "clientsecret", "codeverifier",
]);

const ATTRIBUTION_PARAMS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]);

const URL_PROPERTY = /(?:^|[_$])(?:url|referrer|href)$/i;

const HTTP_URL = /^https?:\/\//i;

export function sanitizeAnalyticsUrl(value: string): string {
	if (value === "$direct") return value;

	let url: URL;

	try {
		url = new URL(value);
	} catch {
		return "";
	}

	if (url.protocol !== "http:" && url.protocol !== "https:") return "";

	url.username = "";
	url.password = "";
	url.hash = "";

	for (const name of Array.from(url.searchParams.keys())) {
		if (!ATTRIBUTION_PARAMS.has(name)) url.searchParams.delete(name);
	}

	return url.toString();
}

function isProperties(value: AnalyticsValue): value is AnalyticsProperties {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- event properties are arbitrary JSON, so the walk branches on runtime shape.
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isText(value: AnalyticsValue): value is string {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- event properties are arbitrary JSON, so the walk branches on runtime shape.
	return typeof value === "string";
}

function sanitizeValue(value: AnalyticsValue): AnalyticsValue {
	if (Array.isArray(value)) return value.map(sanitizeValue);

	if (isProperties(value)) return sanitize(value);

	if (isText(value) && HTTP_URL.test(value)) return sanitizeAnalyticsUrl(value);

	return value;
}

export function sanitize(properties: AnalyticsProperties): AnalyticsProperties {
	// No prototype, so a property named __proto__ is kept as data.
	const clean: AnalyticsProperties = Object.create(null);

	for (const [name, value] of Object.entries(properties)) {
		if (value === undefined || PRIVATE_FIELDS.has(name.toLowerCase().replace(/[^a-z0-9]/g, ""))) continue;

		clean[name] = isText(value) && URL_PROPERTY.test(name) ? sanitizeAnalyticsUrl(value) : sanitizeValue(value);
	}

	return clean;
}
