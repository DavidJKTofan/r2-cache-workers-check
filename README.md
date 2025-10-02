# Cloudflare Worker for R2 with Cache API

A Cloudflare Worker written in TypeScript that serves objects from an R2 bucket and uses the Cache API to improve performance and hopefully reduce R2 costs, specifically [Class B operations](https://developers.cloudflare.com/r2/pricing/#class-b-operations).

## Use Case Flow

1. A request is made to the Worker with a path corresponding to an object's key (e.g., `https://r2.cf-testing.com/image.png`).

2. The Worker checks the default Cloudflare Cache for a matching response.

3. **Cache Hit**: If a match is found, the cached response is immediately returned. A custom `X-Workers-Cache-Status: HIT` header is added for easy verification. Or check the [official `Cf-Cache-Status` header](https://developers.cloudflare.com/cache/concepts/cache-responses/).

4. **Cache Miss**: If no match is found, the Worker proceeds to fetch the object from the bound R2 bucket.

    - If the object doesn't exist in R2, a `404 Not Found` response is returned.

    - If the object exists, a new `Response` is created from the R2 object's body and metadata.

    - A `Cache-Control` header is added to the response to make it cacheable.

    - The complete response object is stored in the cache using `cache.put()`. This is done asynchronously with `ctx.waitUntil()` so it doesn't delay the response to the client.

    - The new response is returned to the client with an `X-Workers-Cache-Status: MISS` header.

Subsequent requests for the same object will result in a cache hit until the cache expires based on the [Least Recently Used (LRU) algorithm](https://developers.cloudflare.com/cache/concepts/retention-vs-freshness/).

> _Generally, every Cache MISS will be going to R2, which will incur R2 Class B operations._

## Setup and Deployment

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/DavidJKTofan/r2-cache-workers-check)

## Testing

1. Upload a file (e.g., `test.txt`) to your R2 bucket (`my-r2-bucket`).

2. Access the file through your worker's configured route: `https://r2.cf-testing.com/test.txt`.

3. **Browser Testing**: Open your browser's developer tools, go to the "Network" tab, and inspect the response headers.

    - First request: You should see `X-Workers-Cache-Status: MISS` header.

    - Second request (and subsequent): You should see `X-Workers-Cache-Status: HIT` header.

4. **Command-Line Testing with `curl`**:

    - Because the cache key is based on the request method, a standard `curl -I` (`HEAD` request) will not show a cache hit from a browser (`GET` request). To test for a `GET` request hit, run this command (at least) twice:

```
# Use -I to see headers and -X GET to specify the request method
curl -I -X GET https://r2.cf-testing.com/test.txt

# Or loop
for i in {1..10}; do
  echo "--- Request #$i ---"
  curl -s -I -X GET https://r2.cf-testing.com/cat-pic.jpg | grep -i "x-workers-cache-status"
  sleep 1
done
```

The first run will show a MISS, and the second (or subsequent ones) should show a HIT.

### Snippets

> _Note that the implementation above will incur Workers costs._

Use [Snippets](https://developers.cloudflare.com/rules/snippets/when-to-use/) as an alternative to Workers:
```javascript
/**
 * Cloudflare Snippet for Caching R2 Objects.
 *
 * This snippet intercepts requests, checks for a cached response, and if not found,
 * fetches the object from a public R2 bucket, caches it, and then returns it.
 * This reduces R2 Class B operations for subsequent requests.
 */

// IMPORTANT: Replace this with the actual public URL of your R2 bucket.
// This MUST be different from the domain the snippet runs on to avoid fetch loops.
// For example, use the r2.dev public URL for development, or a separate Custom Domain for production.
const R2_PUBLIC_URL = "https://r2.automatic-demo.com";

export default {
  async fetch(request, env, ctx) {
    try {
      console.log(`[Snippet] Processing: ${request.method} ${request.url}`);

      // 1. Get a handle to the default cache.
      const cache = caches.default;
      // Log the cache key details before attempting to match.
      console.log(`[Snippet] Using cache key - URL: ${request.url}, Method: ${request.method}`);

      // 2. Check the cache for a match.
      let response = await cache.match(request);

      if (response) {
        // 3. Cache HIT: If a match is found, create a mutable response to add a header.
        console.log(`[Snippet] Cache HIT for: ${request.url}`);
        const newResponse = new Response(response.body, response);
        newResponse.headers.set("X-Snippets-Cache-Status", "HIT");
        return newResponse;
      }

      // 4. Cache MISS: If no match is found, fetch from the public R2 bucket.
      console.log(`[Snippet] Cache MISS for: ${request.url}.`);

      // Construct the full R2 object URL from the incoming request path.
      const url = new URL(request.url);
      const r2Url = R2_PUBLIC_URL + url.pathname + url.search;
      console.log(`[Snippet] Fetching from R2 URL: ${r2Url}`);


      // Fetch the object from R2.
      const r2Response = await fetch(r2Url, {
        headers: request.headers, // Forward original headers if needed
      });

      console.log(`[Snippet] R2 fetch response status: ${r2Response.status}`);

      // Create a new, mutable response from the R2 response.
      const newResponse = new Response(r2Response.body, r2Response);

      // Check if the object was found in R2.
      if (newResponse.ok) {
        // If found, set cache headers and the custom status header.
        newResponse.headers.set("Cache-Control", "public, s-maxage=3600, max-age=600");
        newResponse.headers.set("X-Snippets-Cache-Status", "MISS");

        // Use ctx.waitUntil() to cache the new response without blocking the client.
        // Check if ctx and waitUntil are available, as they may not be in all execution environments.
        if (ctx && ctx.waitUntil) {
          ctx.waitUntil(cache.put(request, newResponse.clone()));
          console.log(`[Snippet] Caching response for: ${request.url} (non-blocking)`);
        } else {
          console.warn(`[Snippet] ctx.waitUntil not available. Caching response for: ${request.url} (blocking)`);
          // If waitUntil is not available, the cache operation will block the response.
          await cache.put(request, newResponse.clone()); // Creates a Cache Key based on original request, using the Body of the second R2 Public Custom Domain
        }

      } else {
        // If not found (e.g., 404), just add the status header.
        newResponse.headers.set("X-Snippets-Cache-Status", `R2_FETCH_FAILED_STATUS_${r2Response.status}`);
      }

      // Return the response to the client.
      return newResponse;

    } catch (e) {
      console.error(`[Snippet] Worker threw exception: ${e.message}`, e.stack);
      return new Response(`An internal error occurred: ${e.message}`, { status: 500 });
    }
  },
};
```

> _While this setup works great for caching entire static assets like images or documents, it is not ideal for video streaming. Maybe take a look at [Cloudflare Stream](https://developers.cloudflare.com/stream/)._

* * * *

# Disclaimer

This project is intended for educational and personal use. You are responsible for implementing appropriate security and operational measures for production deployments. Always audit and test before production rollout.

The domains might not work always, or not anymore at all in the near future.
