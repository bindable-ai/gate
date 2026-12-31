# Changelog

## 0.1.1

- Every upload of offline records names its chain: `chain.client`, and
  `chain.instance`, a random id made once for this Gate on this computer and
  kept in `instances.json` in the offline folder. Clients and computers that
  share a Gate credential each keep a chain Bindable takes. A Bindable that does
  not know `chain` is sent the same records without it.
- `offline_chain_not_authorized` is a refusal for good: the records are kept,
  not sent again, and the person is told why.
- A partial outage is one outage. Where Bindable answers and its reviews fail,
  the outage keeps its start, its 10 minutes and who accepted, and nothing says
  that reviews are working again. Only an answered review ends an outage. The
  check for whether Bindable is back asks `GET /health`, with no credential.
- Where Bindable refuses offline records for good, the Gate says so once, with
  the reason, and moves them to `refused-<gate>.jsonl`. Later records are sent.
  Before, one such refusal stopped every later record.

## 0.1.0

First release.

- On NemoClaw, `BINDABLE_GATE_CREDENTIAL` can hold OpenShell's placeholder
  instead of the credential: the plugin sends it unchanged in the
  `Authorization` header to Bindable only, and never logs it.
- Offline mode, from the core: while Bindable is unreachable the agent's
  offline setting decides each tool call, and the plugin's lines go to the
  Gateway's log. `bindable-gate offline accept` comes from the
  `bindable-gate` Python package, which an OpenClaw-only machine needs
  installed for *ask me first*.
- `before_tool_call`, with no matcher, reviews every tool call: built-in,
  plugin and MCP.
  - Released: returns nothing.
  - Blocked: `{ block: true, blockReason }` with Bindable's reason.
  - No decision: `{ block: true, blockReason: "decision unavailable" }`.
- The Proposal is built from `toolName`, `params`, `toolKind`,
  `derivedPaths`, `runId`, `toolCallId`, `agentId` and `sessionKey`.
- `BINDABLE_AGENT_ID` is the agent's did:webvh DID, and nothing else is
  accepted. The connected message names the agent by it.
- `after_tool_call`, with no matcher, reports the enforcement outcome of each
  call that ran. `gate_version` is `gate-openclaw/0.1.0`.
- Never throws in a hook or at registration:
  - A configuration that cannot be used is logged once at startup, and every
    call is then blocked with the reason.
  - The hook's timeout is pinned at 15 seconds, and the Gate answers within
    12.
- The startup line says whether the Gate signs: `every Proposal is signed
  with agent key <key id>`, or `nothing is signed, because
  BINDABLE_AGENT_KEY_FILE is not set`. A key file that cannot be read or is
  not ECDSA P-256 blocks every call, with that reason.
- Standalone mode: with no Gate credential, the plugin logs once at startup
  that the agent is recording locally and is not connected to Bindable. Every
  call is allowed and kept on the local Track.
- One bundled file: the archive installs with no dependencies of its own.
