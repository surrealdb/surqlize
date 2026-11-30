import { Effect } from "effect";
import {
	type SurrealDecodeError,
	SurrealUnsuccessfulApiError,
} from "surrealdb";
import type {
	ApiEndpointSchema,
	ApiMethodDef,
	ApiMethods,
	HttpMethod,
} from "../schema/api";
import type { AbstractType } from "../types";
import { checkValue, throwIfInvalid } from "../validation.ts";
import { decode, invokeApi } from "./core.ts";
import { runFacade } from "./facade.ts";
import type { RequestOptions, SurrealHandle } from "./request.ts";

// ---------------------------------------------------------------------------
// Type-level helpers
// ---------------------------------------------------------------------------

/**
 * Builds a type-level map from endpoint path to its method definitions.
 * Given `[ApiEndpointSchema<"/users", M1>, ApiEndpointSchema<"/posts", M2>]`,
 * produces `{ "/users": M1; "/posts": M2 }`.
 */
type EndpointsMap<E extends ApiEndpointSchema[]> = {
	[K in E[number] as K["path"]]: K["methods"];
};

/**
 * Extracts the set of endpoint paths that support a given HTTP method.
 */
type PathsForMethod<Map, M extends HttpMethod> = {
	[P in keyof Map]: M extends keyof Map[P] ? P : never;
}[keyof Map] &
	string;

/**
 * Extracts the inferred response type for a given path and method.
 */
type ResponseType<
	Map,
	P extends string,
	M extends HttpMethod,
> = P extends keyof Map
	? M extends keyof Map[P]
		? Map[P][M] extends { response: AbstractType }
			? Map[P][M]["response"]["infer"]
			: unknown
		: unknown
	: unknown;

/**
 * Extracts the inferred request body type for a given path and method.
 */
type RequestType<
	Map,
	P extends string,
	M extends HttpMethod,
> = P extends keyof Map
	? M extends keyof Map[P]
		? Map[P][M] extends { request: AbstractType }
			? Map[P][M]["request"]["infer"]
			: undefined
		: undefined
	: undefined;

/**
 * The response shape returned by API endpoints.
 */
export interface ApiResponse<T> {
	body?: T;
	headers?: Record<string, string>;
	status?: number;
}

/** Whether an HTTP status is a success: 2xx, as the SDK's `.value()` has it. */
function isSuccess(status: number): boolean {
	return status >= 200 && status < 300;
}

// ---------------------------------------------------------------------------
// ApiClient
// ---------------------------------------------------------------------------

/**
 * A type-safe wrapper around the SurrealDB SDK's `SurrealApi` that validates
 * responses against Surqlize endpoint schemas, and request bodies too when the
 * ORM is {@link Orm.validated | validated}.
 *
 * Created via `db.api()` on an {@link Orm} instance.
 *
 * A call whose status is outside 2xx rejects with the SDK's
 * `SurrealUnsuccessfulApiError`, which holds the path, method, status, headers
 * and the raw body, which is not parsed against the declared response type.
 *
 * @typeParam E - Tuple of {@link ApiEndpointSchema} types.
 */
export class ApiClient<E extends ApiEndpointSchema[] = ApiEndpointSchema[]> {
	private schemas: Map<string, ApiMethods>;

	constructor(
		private readonly surreal: SurrealHandle,
		endpoints: E,
		private readonly validate = false,
		private readonly request: RequestOptions = {},
	) {
		this.schemas = new Map();
		for (const ep of endpoints) {
			this.schemas.set(ep.path, ep.methods);
		}
	}

	// -------------------------------------------------------------------
	// Internal helpers
	// -------------------------------------------------------------------

	private getMethodDef(
		path: string,
		method: HttpMethod,
	): ApiMethodDef | undefined {
		return this.schemas.get(path)?.[method];
	}

	private parseBody(body: unknown, path: string, method: HttpMethod): unknown {
		const def = this.getMethodDef(path, method);
		if (def?.response && body !== undefined) {
			return def.response.parse(body);
		}
		return body;
	}

	/**
	 * Invoke the endpoint: the core's Effect of it, run on the ORM's client or
	 * session. The request body is checked first when validation is on.
	 */
	private invoke<T>(
		path: string,
		method: HttpMethod,
		body?: unknown,
	): Promise<ApiResponse<T>> {
		const check = (): void => {
			const request = this.getMethodDef(path, method)?.request;
			if (!this.validate || !request) return;
			throwIfInvalid(
				checkValue(request, body),
				undefined,
				`request body for ${method.toUpperCase()} ${path}`,
			);
		};
		return runFacade(this.surreal, this.request, (port) =>
			Effect.flatMap(
				invokeApi(path, method, body, check, port, {}),
				(
					response,
				): Effect.Effect<
					ApiResponse<T>,
					SurrealUnsuccessfulApiError | SurrealDecodeError
				> =>
					// The declared response is the success type, so a failure body is
					// left raw, in the error, instead of being parsed against it.
					!response.ok || !isSuccess(response.status)
						? Effect.fail(
								new SurrealUnsuccessfulApiError({
									path,
									method,
									status: response.status,
									headers: response.headers,
									body: response.body,
								}),
							)
						: Effect.map(
								// Parsed against the declared response type when there is one.
								decode(0, () => this.parseBody(response.body, path, method)),
								(parsed): ApiResponse<T> => ({
									status: response.status,
									headers: { ...response.headers },
									body: parsed as T | undefined,
								}),
							),
			),
		);
	}

	// -------------------------------------------------------------------
	// Public API
	// -------------------------------------------------------------------

	/**
	 * Invoke a user-defined GET API endpoint.
	 *
	 * @param path - The endpoint path.
	 * @returns The typed API response.
	 */
	get<P extends PathsForMethod<EndpointsMap<E>, "get">>(
		path: P,
	): Promise<ApiResponse<ResponseType<EndpointsMap<E>, P, "get">>> {
		return this.invoke(path, "get");
	}

	/**
	 * Invoke a user-defined POST API endpoint.
	 *
	 * @param path - The endpoint path.
	 * @param body - The request body.
	 * @returns The typed API response.
	 */
	post<P extends PathsForMethod<EndpointsMap<E>, "post">>(
		path: P,
		body?: RequestType<EndpointsMap<E>, P, "post">,
	): Promise<ApiResponse<ResponseType<EndpointsMap<E>, P, "post">>> {
		return this.invoke(path, "post", body);
	}

	/**
	 * Invoke a user-defined PUT API endpoint.
	 *
	 * @param path - The endpoint path.
	 * @param body - The request body.
	 * @returns The typed API response.
	 */
	put<P extends PathsForMethod<EndpointsMap<E>, "put">>(
		path: P,
		body?: RequestType<EndpointsMap<E>, P, "put">,
	): Promise<ApiResponse<ResponseType<EndpointsMap<E>, P, "put">>> {
		return this.invoke(path, "put", body);
	}

	/**
	 * Invoke a user-defined DELETE API endpoint.
	 *
	 * @param path - The endpoint path.
	 * @param body - Optional request body.
	 * @returns The typed API response.
	 */
	delete<P extends PathsForMethod<EndpointsMap<E>, "delete">>(
		path: P,
		body?: RequestType<EndpointsMap<E>, P, "delete">,
	): Promise<ApiResponse<ResponseType<EndpointsMap<E>, P, "delete">>> {
		return this.invoke(path, "delete", body);
	}

	/**
	 * Invoke a user-defined PATCH API endpoint.
	 *
	 * @param path - The endpoint path.
	 * @param body - The request body.
	 * @returns The typed API response.
	 */
	patch<P extends PathsForMethod<EndpointsMap<E>, "patch">>(
		path: P,
		body?: RequestType<EndpointsMap<E>, P, "patch">,
	): Promise<ApiResponse<ResponseType<EndpointsMap<E>, P, "patch">>> {
		return this.invoke(path, "patch", body);
	}

	/**
	 * Invoke a user-defined TRACE API endpoint.
	 *
	 * @param path - The endpoint path.
	 * @param body - Optional request body.
	 * @returns The typed API response.
	 */
	trace<P extends PathsForMethod<EndpointsMap<E>, "trace">>(
		path: P,
		body?: RequestType<EndpointsMap<E>, P, "trace">,
	): Promise<ApiResponse<ResponseType<EndpointsMap<E>, P, "trace">>> {
		return this.invoke(path, "trace", body);
	}
}
