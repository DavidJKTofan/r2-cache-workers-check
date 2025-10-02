/**
 * An interface for the environment variables and bindings configured in wrangler.toml.
 * 'R2_BUCKET' is the binding for the R2 bucket.
 */
export interface Env {
	R2_BUCKET: R2Bucket;
}

/**
 * The main fetch handler for the Cloudflare Worker.
 * This function intercepts incoming requests and implements the caching logic.
 */
export default {
	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext
	): Promise<Response> {
		const url = new URL(request.url);
		const key = url.pathname.slice(1);

		// 1. Check if the request is for the root path or an empty key.
		// If so, return a simple informational response.
		if (key === '') {
			return new Response(
				'Welcome! Please request an object by its key, e.g., /image.png',
				{ status: 200 }
			);
		}

		try {
			// 2. Try to find the response in the default cache.
			// The `request` object itself is used as the key.
			const cache = caches.default;
			let response = await cache.match(request);

			if (response) {
				// 2a. If found, return the cached response.
				console.log(`Cache HIT for key: ${key}. Serving from cache.`);
				// Add a header to indicate the cache status for debugging.
				const headers = new Headers(response.headers);
				headers.set('X-Workers-Cache-Status', 'HIT');
				return new Response(response.body, {
					...response,
					headers: headers,
				});
			}

			console.log(`Cache MISS for key: ${key}. Fetching from R2.`);

			// 3. If not in cache, get the object from the R2 bucket.
			const object = await env.R2_BUCKET.get(key); // This will incur R2 Class B operations

			if (object === null) {
				// 3a. If the object is not found in R2, return a 404 response.
				return new Response(`Object Not Found: ${key}`, { status: 404 });
			}

			// 3b. If the object is found, create a new response.
			const headers = new Headers();
			object.writeHttpMetadata(headers);
			headers.set('etag', object.httpEtag);
			// Set a Cache-Control header to control how long the object stays in cache.
			// s-maxage is for shared caches like Cloudflare's edge cache.
			// max-age is for the client's browser cache.
			headers.set('Cache-Control', 'public, s-maxage=3600, max-age=600');

			response = new Response(object.body, {
				headers,
			});

			// 4. Cache the new response.
			// Use ctx.waitUntil to ensure this happens in the background
			// and doesn't block sending the response to the user.
			// We must clone the response because a Response body can only be read once.
			ctx.waitUntil(cache.put(request, response.clone()));

			// Add a header to indicate the cache status for debugging.
			response.headers.set('X-Workers-Cache-Status', 'MISS');

			return response;

		} catch (e: any) {
			console.error(`Error processing request for key ${key}:`, e);
			return new Response('An internal error occurred', { status: 500 });
		}
	},
};
