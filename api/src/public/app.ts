import Fastify, { type FastifyError, type FastifyInstance, type FastifyPluginAsync } from 'fastify'
import cors from '@fastify/cors'
import compress from '@fastify/compress'
import etag from '@fastify/etag'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import { serializerCompiler, validatorCompiler, jsonSchemaTransform } from 'fastify-type-provider-zod'
import type { ClickHouseClient } from '../db/client.ts'
import { registerCacheControl } from './cacheControl.ts'
import { errorEnvelope } from './schemas/common.ts'
import { serviceRoutes } from './routes/service.ts'
import { proxyRoutes } from './routes/proxy.ts'
import { assetsRoutes } from './routes/assets.ts'
import { accountsRoutes } from './routes/accounts.ts'
import { feesChartsRoutes } from './routes/feesCharts.ts'
import { webStatsRoutes } from './routes/webStats.ts'
import { lendingRoutes } from './routes/lending.ts'
import { tradesRoutes } from './routes/trades.ts'
import { chainRoutes } from './routes/chain.ts'
import { gigahdxRoutes } from './routes/gigahdx.ts'
import { dcaRoutes } from './routes/dca.ts'
import { intentsRoutes } from './routes/intents.ts'
import { pricesRoutes } from './routes/prices.ts'
import { poolsRoutes } from './routes/pools.ts'
import { dexscreenerRoutes } from './routes/dexscreener.ts'
import { statsRoutes } from './routes/stats.ts'
import { coingeckoRoutes } from './routes/coingecko.ts'
import { defillamaRoutes } from './routes/defillama.ts'
import { activityRoutes } from './routes/activity.ts'
import { governanceRoutes } from './routes/governance.ts'
import { crossChainRoutes } from './routes/crossChain.ts'
import { limiterFromEnv, registerRequestAdmission, registerRouteLogComment } from '../db/admission.ts'

// Every public route plugin, registered in order. A new endpoint group is added
// here and nowhere else, so the app's composition stays one readable list.
export const PUBLIC_ROUTE_PLUGINS: Array<FastifyPluginAsync<{ client: ClickHouseClient }>> = [
  serviceRoutes,
  proxyRoutes,
  assetsRoutes,
  accountsRoutes,
  feesChartsRoutes,
  webStatsRoutes,
  lendingRoutes,
  tradesRoutes,
  chainRoutes,
  gigahdxRoutes,
  dcaRoutes,
  intentsRoutes,
  pricesRoutes,
  poolsRoutes,
  dexscreenerRoutes,
  statsRoutes,
  coingeckoRoutes,
  defillamaRoutes,
  activityRoutes,
  governanceRoutes,
  crossChainRoutes,
]

// A registered route, as reported to the optional `onRoute` observer below.
export interface PublicRouteInfo {
  method: string | string[]
  url: string
}

export interface PublicAppOptions {
  client: ClickHouseClient
  logger?: boolean
  // Called once per registered route, in registration order. The contract test
  // uses it to assert the OpenAPI document covers every route that exists —
  // reading fastify's own registration events rather than re-deriving the route
  // list, which is the only way a nested or parameterised path (`/v1/dca/
  // schedules/:id/executions`) cannot silently go undocumented.
  onRoute?: (route: PublicRouteInfo) => void
}

// Builds the public API without listening, so tests can drive it through
// app.inject(). src/public/server.ts owns the process lifecycle.
export async function buildPublicApp({ client, logger = true, onRoute }: PublicAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger,
    // Trust X-Forwarded-For/X-Real-IP only from loopback/link-local/private-range
    // hops — exactly the api-public-nginx sidecar on the compose network. Without
    // it every request's req.ip collapses to the sidecar's container address and
    // @fastify/rate-limit keys all callers into one bucket. Never widen this to
    // bare `true`, which would trust XFF from any hop including a public client
    // spoofing it. Same rationale as api/src/server.ts.
    trustProxy: ['loopback', 'linklocal', 'uniquelocal'],
  })

  // Added before any route-registering plugin so it observes all of them,
  // including the swagger UI's and any route added directly below.
  if (onRoute) app.addHook('onRoute', route => onRoute({ method: route.method, url: route.url }))

  // zod is the single source of truth for request validation, response
  // serialization, and the published OpenAPI document.
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  // All routes are anonymous reads. A fixed wildcard avoids reflecting arbitrary
  // origins (and the resulting Vary: Origin fragmentation in shared caches).
  // The reads a request starts share 7 of the pool's 10 sockets (db/admission.ts).
  // Each read names its route in system.query_log.
  registerRouteLogComment(app, 'public')
  registerRequestAdmission(app, limiterFromEnv('API_REQUEST_QUERY', { max: 7, waitMs: 10_000, queue: 400 }))
  await app.register(cors, { origin: '*' })
  // Strong ETag over the response body, so the sidecar's
  // `proxy_cache_revalidate on` and browsers can revalidate an expired entry for
  // a 304 instead of re-transferring the payload. Registered BEFORE compress so
  // the validator is a hash of the canonical uncompressed representation:
  // measured, an identity and a gzip response of the same resource then carry
  // the same ETag, and compress adds `Vary: Accept-Encoding`, so no shared cache
  // mixes encodings under one entry.
  await app.register(etag)
  await app.register(compress, { global: true, encodings: ['br', 'gzip', 'deflate'] })
  // An abuse brake, not a quota: generous enough that a UI page's fan-out and a
  // feed's polling never see it, low enough to bound a single scraper.
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' })

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Hydration Public API',
        version: '1.0.0',
        description: 'Versioned REST surface over the Hydration indexer. Addresses are lowercase hex public keys (never SS58), timestamps are ISO-8601 UTC, token amounts are strings and USD values are 2-decimal strings, and asset ids are decimal strings. Every error response, on every route, is `{ "error": { "code": "bad_request" | "not_found" | "rate_limited" | "upstream_error" | "internal", "message": "…" } }` with the matching HTTP status. /v1 is additive-only; a breaking change means /v2.',
      },
      servers: [{ url: '/' }],
    },
    transform: jsonSchemaTransform,
  })
  // The docs page runs the Swagger UI's scripts, so it carries the plugin's
  // hash-based CSP, and no other site may frame it.
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    staticCSP: true,
    transformStaticCSP: header => header.replace("frame-ancestors 'self'", "frame-ancestors 'none'"),
  })
  // The raw document, for codegen and contract tests.
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger())

  // Nothing on this host is a page: /docs is the Swagger UI of a JSON API and
  // every other route is data a crawler would list as raw JSON, so the crawler
  // file forbids everything. It is served by this process rather than by the
  // nginx sidecar, which is a cache in front of it and serves no files.
  app.get('/robots.txt', { schema: { hide: true } }, async (_req, reply) => reply
    .type('text/plain; charset=utf-8').send('User-agent: *\nDisallow: /\n'))

  registerCacheControl(app)

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errorEnvelope('not_found', `no route ${req.method} ${req.url}`))
  })

  // One error shape for the whole surface. 5xx details stay in the log: an
  // internal message is not part of a public contract. Every other 4xx (406,
  // 415, 422, …) is a caller problem, so it reports the bad_request family
  // rather than being mislabelled as an internal fault.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500
    // A read refused for lack of a request slot (db/admission.ts) is load, not a
    // fault: it says so, and when to retry (the admission hook sets Retry-After).
    if (err.code === 'API_BUSY') {
      req.log.warn({ code: err.code }, 'request refused: busy')
      return reply.code(503).send(errorEnvelope('upstream_error', 'the API is busy; retry after the Retry-After seconds'))
    }
    // An explorer read-model upstream failed (services/explorerUpstream.ts): 502, or 503
    // with Retry-After when it is transient. The detail stays in the log.
    if (err.code === 'UPSTREAM_ERROR') {
      req.log.warn({ err }, 'explorer upstream failed')
      const retryAfter = (err as { retryAfter?: unknown }).retryAfter
      if (status === 503 && typeof retryAfter === 'number') reply.header('retry-after', String(retryAfter))
      if (status === 400) {
        const reason = (err as { publicMessage?: unknown }).publicMessage
        return reply.code(400).send(errorEnvelope('bad_request', typeof reason === 'string' ? reason : 'a parameter was refused'))
      }
      return reply.code(status === 503 ? 503 : 502).send(errorEnvelope('upstream_error', status === 503
        ? 'the data source is temporarily unavailable; retry after the Retry-After seconds'
        : 'the data source failed to answer'))
    }
    if (status >= 500) req.log.error(err)
    const code = status >= 500 ? 'internal'
      : status === 404 ? 'not_found'
      : status === 429 ? 'rate_limited'
      : 'bad_request'
    reply.code(status).send(errorEnvelope(code, status >= 500 ? 'internal error' : err.message))
  })

  for (const plugin of PUBLIC_ROUTE_PLUGINS) await app.register(plugin, { client })
  return app
}
