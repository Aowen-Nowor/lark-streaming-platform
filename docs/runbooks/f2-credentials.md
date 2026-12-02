# F2 credentials and verification runbook

## Injection contract

The operator injects the credential file at **`/data/home/.config/lsp/l3.env`** on
the development/service machine, outside every repository and worktree. Its mode
must be **0600**, owned by the service-start user; the containing directory should
be 0700. Keep backups, editor swap files and diagnostic bundles equally private.
The repository ignores `l3.env` as defense in depth; never put credentials in Git,
PRs, task reports, shell history or command arguments.

Required injected keys (names only; no values belong in this runbook):

| File key | Consumer |
| --- | --- |
| `APP_ID` | Export as `FEISHU_APP_ID` for the TypeScript CLI/smoke |
| `APP_SECRET` | Export as `FEISHU_APP_SECRET` for the TypeScript CLI/smoke |
| `CHAT_ID` | Export as `FEISHU_CHAT_ID` for the live smoke target |
| `FEISHU_VERIFICATION_TOKEN` | CLI HTTP callback validation |

`FEISHU_ENCRYPT_KEY` is additionally needed when HTTP callback payload encryption
is enabled. Optional public settings include `FEISHU_DOMAIN`, `LSP_AGENT`,
`LSP_HERMES_URL` and `LSP_CALLBACK_PORT`. The real endpoint smoke requires the
explicit non-secret opt-in `FEISHU_E2E_REAL=1`; reply-anchor smoke also requires
`FEISHU_ANCHOR_MESSAGE_ID` belonging to a real trigger message accessible to the
same bot. The default smoke does not require a verification token, but the full
F2 callback workflow does.

**The application does not auto-load `l3.env` or `.env`.** `src/cli.ts` and
`scripts/smoke-feishu.ts` read `process.env`; the file is loaded only by the
operator in the shell that starts the service. Exporting keys in another shell,
or relying on the filename to trigger loading, has no effect. Do not fetch
credentials from another process or another account to compensate.

## Safe service-start flow

Use a trusted operator-provisioned file containing only shell-compatible
assignments. Sourcing executes shell syntax; ownership and permissions do not
make an untrusted file safe. Validate its provenance before loading it. The
following Bash subshell keeps exported secrets out of the parent shell, checks
metadata without reading out contents, and disables tracing before sourcing:

```bash
(
  set +x
  set -euo pipefail
  umask 077
  credential_file=/data/home/.config/lsp/l3.env
  test ! -L "$credential_file"
  test -f "$credential_file"
  test "$(stat -c '%u' "$credential_file")" = "$(id -u)"
  test "$(stat -c '%a' "$credential_file")" = 600
  set -a
  . /data/home/.config/lsp/l3.env
  set +a
  : "${APP_ID:?APP_ID missing}" "${APP_SECRET:?APP_SECRET missing}"
  : "${CHAT_ID:?CHAT_ID missing}" "${FEISHU_VERIFICATION_TOKEN:?FEISHU_VERIFICATION_TOKEN missing}"
  export FEISHU_APP_ID="$APP_ID" FEISHU_APP_SECRET="$APP_SECRET" FEISHU_CHAT_ID="$CHAT_ID"
  unset APP_ID APP_SECRET CHAT_ID
  npm run dev
)
```

For the explicitly authorized real API smoke, replace `npm run dev` inside that
subshell with `FEISHU_E2E_REAL=1 npm run smoke`. This sends real messages to the
injected chat; it is never part of offline verification. Only the operator may
provision or repair the file/directory modes; do not search for replacement
credentials if the file is absent. The current service process must be restarted
to inherit rotated values. Keep a single long-connection instance per app while
validating, so another instance cannot consume the callback.

Never use `cat`, `head`, `echo`, `printenv`, `env`, `set`, `export -p`, `set -x` or
shell tracing to inspect secret values. Do not read `/proc` (including process
environments, command lines or file descriptors) to discover credentials. Do not
paste the file into a terminal, browser, tool response or report. Report only
presence/absence, ownership/mode failures, variable names, operation outcomes and
sanitized error codes. Missing-value checks above name the key without its value.

## What the gates establish

`npm run verify` performs `npm ci --offline --ignore-scripts --no-audit --no-fund`,
then typecheck and the entire Vitest suite. Dependencies must already be in the
local npm cache. A cold cache fails instead of reaching the registry; an operator
can prepare dependencies separately with `npm ci --no-audit --no-fund` when
network use is authorized. CI performs this preparation before the same verify
gate. No credentials or real API calls are needed by the tests.
`test/offline-setup.ts` rejects default fetch and socket connections, so a missing
network injection fails locally rather than contacting a service.

| Check | Required offline gate? | Evidence and limits |
| --- | --- | --- |
| Engine reply anchor, definitive dead-anchor fallback, ambiguous delivery isolation | Yes, `test/engine-boundaries.test.ts` and existing runtime/edge tests | Same card ID, one delivery, no channel switch on unknown results |
| Tier A clarify/stop | Yes, `test/edge.test.ts`, `test/engine-boundaries.test.ts`, `test/seal.test.ts` | Rendered callback values traverse the installed SDK/Edge; engine tests cover the clarify window, paused buffers, resume and stop |
| Guard action/owner matrix | Yes, `test/guards.test.ts` | Independent expectations from `docs/design/02-engine.md` §5 |
| Transport/render boundaries | Yes, `test/transport.test.ts`, `test/render.test.ts` | Injected fetch, wire payloads, local size rejection, phase controls, purity |
| Real reply-anchor smoke | No, explicit F2/L3 opt-in | `scripts/smoke-feishu.ts` only attempts reply when `FEISHU_ANCHOR_MESSAGE_ID` exists; absent anchor is a skip, not evidence of successful reply |
| Actual user clicking a button | No, explicit F2 callback session | Requires real credentials, app console subscription, a real user and observed runtime/engine result |

The existing `npm run smoke` exercises real **transport and rendering**, not
human clicks, SDK connection establishment or the full interaction round trip.
The existing reply smoke creates and replies with a streaming card; it does not
seal that extra card, so use a disposable validation chat and record/clean up the
message after inspection. Do not call its aggregate PASS a reply or button PASS
if the relevant step was skipped or was never exercised.

## Real buttons versus injected tests: findings and known limits

The checked-in `test/edge.test.ts` replaces only `WSClient.start` and outgoing
frames, and invokes the installed SDK's private `handleEventData` with synthetic
fragments. This usefully covers fragment assembly, dispatcher flattening and ACK
behavior, but bypasses real connection/authentication, Feishu console settings
and the user's client. The R2 tests additionally extract callback values from
actual rendered stop/clarify/approval controls instead of constructing all values
by hand. They remain **offline injection tests**, not live button verification.

One local mismatch is fixed in R2: `renderInteractionPending` emits
`lsp_interaction=select` on dropdowns with the selected ordinal separately in
`action.option`; Edge previously forwarded `select` instead of `option:<ordinal>`.
Tests cover button/dropdown equivalence, including ordinal `0`, via WS and HTTP.

Two differences must stay visible in live acceptance:

1. **Transport authentication differs by entry point.** The installed SDK's
   `WSClient.handleEventData` dispatches with `{ needCheck: false }`, trusting its
   established app-authenticated WS connection. The injected SDK frames therefore
   do not verify `header.token`. The HTTP fallback in `FeishuEdge.handleHttp`
   explicitly returns 503 without `FEISHU_VERIFICATION_TOKEN`, 403 for a mismatch,
   and decrypts only with the configured encryption key. A WS test with a fake
   token must not be reported as an HTTP token-verification test. Do not add a
   second token requirement to WS based on fabricated payloads; that could reject
   valid trusted-channel callbacks.
2. **Interaction-card settlement is not established against a real endpoint.**
   `requestInteraction` stores the return of `transport.deliverCard` as
   `interactionMessageId`; `deliverCard` returns an IM `message_id`.
   `resolveInteractionTurn` and `expireInteraction` pass that identifier to
   `cardkitUpdate`, whose URL is `/cardkit/v1/cards/<card_id>`.
   `FakeTransport` accepts any identifier, masking this mismatch; settlement also
   catches update errors as decorative. An ACK/Confirmed assertion with this fake
   is not proof that the user's real pending card becomes non-interactive. A safe
   follow-up needs a transport result carrying both CardKit card ID and IM message
   ID, all callers audited, a design decision on compatibility, and real-endpoint
   verification. R2 preserves this API boundary and documents the limitation
   instead of claiming a verified real-button fix.

For live acceptance, configure **both** event subscription
`im.message.receive_v1` and callback subscription `card.action.trigger` for long
connection in the app console, start exactly one instance with the injected
exports, and exercise stop, clarify option `0`, a nonzero dropdown choice and
free text. Record the render control/choice, callback receipt, immediate ACK,
runtime response, resume/abort outcome and whether the visible controls actually
settled. Check HTTP independently if that deployment uses webhook fallback.
Never include credentials or raw credential-bearing payloads in this evidence.
