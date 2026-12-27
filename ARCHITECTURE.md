# Architecture
One process: HTTP API, SSE gateway and dispatch worker (`RUN_WORKER=false` turns the worker off).
Postgres holds orders, offers and rider load. Redis holds locations, the queue and pub/sub.

## No double assignment
- Accept runs in one transaction: lock order, lock offer, check pending and unexpired, then
  `UPDATE actors SET active=active+1 WHERE active<capacity`.
- A CHECK constraint keeps `active <= capacity`; partial unique indexes allow one pending and one accepted offer per order.
- Dispatch locks the order, then claims a rider with `FOR UPDATE SKIP LOCKED`.

## Late accept
Expiry is checked inside the transaction against the database clock, so it returns `409 OFFER_EXPIRED`
even if the timeout job has not run.

## Lost jobs
A sweep every 3 s re-queues READY orders that have no live offer.

## Location scaling
A ping is `GEOADD` + `ZADD` in Redis and never touches Postgres unless the rider is carrying an order.
100 riders is about 20 writes/s. Next steps: one geo key per city or zone, throttle tracking fan-out,
and cache order data used for ETA.

## Limits
- ETA is straight-line distance at 20 km/h, with a 15 minute prep estimate.
- Events are published after commit and are not replayed; a reconnecting client gets a fresh snapshot.
- No route-aware batching; riders can carry up to their capacity.
- Several instances would each run the sweep; dispatch is safe to repeat, but it adds duplicate work.
