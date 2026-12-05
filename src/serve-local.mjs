import { serve } from '@hono/node-server'
import { app } from './server.mjs'
serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 8787) }, info => console.log(`listening on ${info.port}`))
