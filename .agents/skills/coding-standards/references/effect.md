# Effect

## Services and Layers

- No service for data, pure functions, or forwarding wrappers. A service owns I/O, resources, time, or real variation.
- Yield dependencies when building the Layer and close over them. Yield per-request context inside the method.
- A Layer that starts a stream, listener, or long-lived fiber forks it with `Effect.forkScoped` so acquisition completes.
- Name service methods `Effect.fn("Capability.operation")`. Use `Effect.fnUntraced` only for internal helpers.
- Use `Clock`, `Random`, `Config`, `HttpClient`, `FileSystem`, and `Path` before writing an app service for them, and keep `Date`, `Math.random`, and `fetch` out of Effect code.
- Keep `new Promise` and platform APIs inside the adapter that owns them.
- Use `effect/Cache` or `ScopedCache`, never a hand-rolled `Map` TTL cache or in-flight map.

## Configuration

- Read environment config once, through `Config` at the composition root, and pass typed values inward.
- Read credentials with `Config.Redacted`, and keep them `Redacted` until the final I/O call.

## Errors

- Define typed failures with `Schema.TaggedError`, not `Data.TaggedError`.
- Give every `Effect.try` and `Effect.tryPromise` a `catch` that returns a tagged error.
- Recover typed errors at the narrowest boundary. Catch defects and interrupts only in a supervisor.
- Translate with `catchTag` per case and pass already-correct errors through. Use `mapError` only when every input error means the same thing.
- Retry only where repeating is safe, and let exhausted failures surface.

## Schema and HTTP

- Absent key: `Schema.optionalKey`. Use `Schema.optional` only when an explicit `undefined` is in the contract.
- `Schema.Defect` does not redact. Never serialize or log a raw cause.
- Keep `Schema.decode*` results private to the module. Export a unary parser without parse options.
- Make outgoing HTTP calls with `HttpClient` from `effect/http`. A raw `fetch` inside `Effect.tryPromise` passes on its `AbortSignal`.

## Tests

- Use `it.effect`, not `Effect.runPromise` or `runSync`. Use `it.live` when real time is the behavior, including real-process timeouts.
- Fork the sleeping effect, then `TestClock.adjust`.
- Synchronize with `Deferred`, `Queue`, `Latch`, or `Ref`, never with sleeps.
