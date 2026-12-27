# Tomato Live
Order dispatch and live tracking backend. Node, Fastify, PostgreSQL, Redis (GEO, pub/sub), BullMQ.
API docs: `/docs`.

## Run
    docker compose up -d
    npm install
    ENABLE_EVAL_HOOKS=true npm start
    npm test            # race tests, against the running server
    npm run simulate    # 100 moving riders, 200 orders
Use a disposable database for tests. Variables are listed in `.env.example`.

## Flow
1. `POST /api/auth/register` or `/login` returns a JWT.
2. Customer: `POST /api/orders` with `Idempotency-Key`, body `{"restaurant_id", "items":[{"name","qty","price"}], "drop":{"lat","lng"}}`.
3. Payment provider: signed `POST /api/payments/webhook`.
4. Restaurant: status `ACCEPTED`, then `READY`, which triggers dispatch.
5. Rider: pings location, reads offers, accepts, sets `PICKED_UP` and `DELIVERED`.

## Tracking (SSE)
`GET /api/orders/:id/track` with `Authorization: Bearer <token>` or `?token=`.
Events: `snapshot`, `status`, `payment`, `rider_assigned`, `location`.
Each carries `status`, `rider_location` and `eta_minutes`.

## Support
`POST /api/support/ask {"question", "order_id"?}`. With `ANTHROPIC_API_KEY` a model phrases the answer from a tool call;
without it a template does. Ops: `GET /api/ops/delays` (admin).
