# Arcue

Arcue is a desktop workspace where artists create and revise 3D assets with an agent. The model, the conversation and the comparison belong together. Optimize for immediate input feedback, an uncluttered view and confidence that the artist's work will survive a crash or a bad edit.

## Where to start

| Change | Entry points |
|---|---|
| A user action, model state or saved data | `packages/protocol` schemas, then `packages/core` command registry and `Platform` |
| Conversation, provider, tools | `packages/core/src/chat.ts`, `packages/agents`, `packages/platform-node`, `apps/cli/src/mcp.ts` |
| Window and timeline | `packages/ui`, `packages/viewport` and `apps/desktop/src/renderer` |
| File import and geometry | `packages/scene`, `packages/import-fbx`, `packages/blend`, `packages/import-blend` |
| Electron, local server or preview | `apps/desktop`, `apps/cli`, `apps/web`. Open routing lives in `apps/cli/src/routing.ts`. |

Use [the verification map](CONTRIBUTING.md#verify-a-change) to reproduce the actual behavior. Pick the evidence before editing. For a UI change, inspect the result at the affected model, pose, view and window size. The browser preview is for shared UI and rendering. Use Electron for desktop interactions. Report what you exercised and any remaining uncertainty.

## Design decisions

- Give shared behavior a command, query or event through `CoreClient`. The core runs in an Electron utility process, a browser worker or a local server. It can restart while its windows stay open. Preserve unsaved input across reconnection, including comment boxes in the tab's `ViewState` and chat drafts by chat ID in `WindowTabs`.
- Treat paths and messages from bridge callers as untrusted. Check paths inside the correct folder, including symbolic links. Keep internal actions off the bridge. A view command belongs to the window showing the asset.
- Keep review I/O in core through `Platform`. Never write beside a model except for a rename requested from its tab. Composition paths are relative to the model's folder.
- Keep expensive import, hashing and screenshot work off the input path. While streaming, update just the changed conversation items. Never wait for a window inside a storage transaction or a review computation.
- Keep the interface quiet. Show controls, panels, outlines and warnings only when useful. Use short sentence case labels. A trash icon deletes or dismisses. A cross closes.
- Choose tokens by meaning. Feedback is orange, sent feedback brick, resolved feedback olive, the playhead red, warnings sand, version changes blue, ghosts teal before and lilac after. Keep other surfaces warm charcoal.
- Explain changes to artists in terms of the model and pose. The runtime skill in `skills/arcue-app` is for the artist's agent. Keep its references focused on Arcue, including the cost of edits that change topology or overwrite rig controls.

## Protect the artist's data

- Review folders follow repo-relative model paths, or live under app data outside a repository. See `review-store.ts`, `relink.ts` and `review-move.ts`. Keep durable model keys through renames and handovers. A copy gets its own key. Move folders through `AssetKeys.moveReview` so both cores see the same ownership.
- Desktop and serve can write concurrently. Take `compositionEdits`, then `#opening` or `loads`, then the session, then the reviews lock. Never nest platform locks. Retry background lock contention on the platform clock. Keep content-addressed staging outside the reviews lock.
- A `ReviewSession.run` computation can repeat. Plan from the supplied review. Put auxiliary writes in `prepare`, undo failed preparations in `rollback`, and defer removals to `afterSave`. The scoped writer checks location and lifetime. Keep tests on the actor-specific platforms from `startTestCore` and `startSecondCore`.
- Chats belong to the project. Each message names the model it was sent on. Keep the queue and in-flight work recoverable, finished blocks immutable, and writes conditional on the observed revision. A late acknowledgement must not cause another send. Treat uncertain delivery separately from refusal.
- Preserve older reviews and never discard data from a newer build. Keep additions optional or defaulted. Check stored formats and migration outcomes in `packages/core/src/persisted-formats.test.ts`. A migration is a new synchronous transaction. Preserve earlier migrations.
- Source vertex numbers anchor feedback. Preserve numbering, barycentric weights and file identity across seams, poses and re-exports. Composition members prefix paths and clips with `<file>//`. Use `splitMemberPath` and the unique file clip name. Display names are for people. Order comments by creation time then ID, and number them by queue position.

## Repository boundaries

- Preserve the generated sources of truth. Use `packages/import-fbx/scripts/build-wasm.mjs`, `packages/blend/test/fixtures/generate.py` and `tools/samples/generate.py` for their respective outputs. Keep vendored fzstd fixes documented in its header and covered by decompression tests.
- `packages/blend` is a standalone public Node package with `.js` import extensions. Its workspace test exports stay private. Publish only the packed tarball through the staging workflow.
- Preserve Electron's RunAsNode support for the CLI and the signed update path. Keep checks in CI or Package. [Contribution and release instructions](CONTRIBUTING.md) cover packaging, signing and publication.
- Write public PRs for outside readers. Explain the change, why it matters and how it was verified. Omit local paths and internal process. Choose one release label from `desktop`, `cli`, `fix` or `internal`.
- Put Vitest tests beside the code. Keep subprocess tests in the dedicated process project. Prefer clear names and reserve code comments for essential usage guidance.
