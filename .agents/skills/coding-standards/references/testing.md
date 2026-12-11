# Testing

- For parsers, constructors, and state machines, add an Effect FastCheck property test with arbitraries derived from the Schema.
- Build invalid fixtures by hand, not from the schema under test.
- Test our transformations and failure behavior, not Schema's own struct or brand mechanics.
- Production branches, exports, and flags exist for production. Never add one only for a test.
- Effect test rules are in [`effect.md`](effect.md#tests).
