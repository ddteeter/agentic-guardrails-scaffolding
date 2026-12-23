# GR-20: `swift-bundle`, checks on the built app (implementation plan)

Design: `docs/superpowers/specs/2026-11-26-swift-pack-design.md` §27.
Issue: dialed.run #1965. The analyzer only: turning it on, the expected
lists and the budget are the adopter's. Not for 0.28.0. TDD throughout.

1. **Config.** `bundle` in `packs/pack.ts` and `packs/swift-stack-keys.ts`,
   printed by `stack-changes.ts`. Done: `config.test.ts` reads it whole,
   partial and malformed, and a deleted key is printed.
2. **Archive.** `swift-bundle-analyzer.ts`: generate, archive, find the app.
   Registered at ci. Done: a failed Release build, a killed one, an archive
   with no app and a stack with no `app` are each reported.
3. **Privacy manifest and size.** Done: seeded missing and unreadable
   manifests, and one byte over and exactly at the budget.
4. **Libraries.** `otool -L` read by `bundle-adapter.ts`. Done: an extra
   framework, an embedded one nothing links, and a stale entry.
5. **Debug modules.** `nm` over the dSYMs, demangled. Done: a module with
   code, one that only extends, and an empty one that passes.
6. **Entitlements.** Build settings, then the file. Done: extra, missing
   and changed values.
7. **Live.** Recordings from the real tools, and a `swift-live` case: the
   clean app passes, and one seeded app fails every check.
8. **Docs.** The adoption guide and the unreleased notes.
