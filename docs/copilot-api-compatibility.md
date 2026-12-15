# Copilot API Compatibility Contract

This report describes the gateway's reviewed public compatibility behavior. It
is a contract for clients and operators, not a promise that every upstream
feature is enabled for every account. Model availability and capabilities are
dynamic; clients must use model discovery instead of a static model list.

## Contract version and source precedence

The gateway sends Copilot API version `2026-08-01` and its configured
integration identity on upstream model, inference, token-count, policy, Auto,
and model-session requests. Client-supplied headers cannot downgrade that
upstream contract.

When sources disagree, compatibility decisions use this precedence:

1. behavior enforced by the current upstream service;
2. explicit integrator guidance;
3. live account-specific model metadata;
4. current first-party client behavior; and
5. generated schemas, when consistent with the preceding sources.

Live `supported_endpoints` metadata is authoritative for inference routing. A
model record that omits `supported_endpoints` receives the legacy
`/chat/completions` assumption only. A request is never sent to an endpoint that
the selected live record excludes.

## Public route and alias table

All data-plane and control-plane routes below use the gateway's normal inference
authentication when it is configured, unless a separate route-specific
authentication model is documented in the main README.

| Family | Method and canonical route | Aliases and notes |
| --- | --- | --- |
| Model discovery | `GET /v1/models` | `GET /models`; `GET /v1beta/models` |
| Single-model discovery | `GET /v1/models/:model` | `GET /models/:model` |
| Model policy | `POST /v1/models/:model/policy` | `POST /models/:model/policy`; account-aware passthrough, not a local policy emulator |
| Chat Completions | `POST /v1/chat/completions` | `POST /chat/completions` |
| Responses HTTP | `POST /v1/responses` | `POST /responses` |
| Responses compaction | `POST /v1/responses/compact` | `POST /responses/compact`; local compatibility compaction |
| Responses WebSocket | WebSocket upgrade on `/v1/responses` | WebSocket upgrade on `/responses` |
| Anthropic Messages | `POST /v1/messages` | No prefix-free alias |
| Anthropic token count | `POST /v1/messages/count_tokens` | No prefix-free alias |
| Embeddings | `POST /v1/embeddings` | `POST /embeddings` |
| Decisions | `POST /v1/decisions` | `POST /decisions`; native JSON passthrough, no dialect translation |
| Image generation | `POST /v1/images/generations` | `POST /images/generations`; native JSON passthrough, no streaming |
| Image editing | `POST /v1/images/edits` | `POST /images/edits`; native JSON or multipart passthrough, no streaming |
| Audio transcriptions | `POST /v1/audio/transcriptions` | No prefix-free alias; Groq or Gemini via the dashboard selection |
| Search compatibility | `POST /v1/alpha/search` | `POST /alpha/search` |
| Google-style generation | `POST /v1beta/models/:model:generateContent` | `POST /v1/models/:model:generateContent`; `POST /models/:model:generateContent` |
| Google-style streaming | `POST /v1beta/models/:model:streamGenerateContent` | `POST /v1/models/:model:streamGenerateContent`; `POST /models/:model:streamGenerateContent` |
| Google-style token count | `POST /v1beta/models/:model:countTokens` | `POST /v1/models/:model:countTokens`; `POST /models/:model:countTokens`; local/native count only, no generation |
| Liveness | `GET` or `HEAD /health` | `GET` or `HEAD /health/health`; unauthenticated and data-free, other methods/children return `404` |
| Model session | `POST /models/session` | Opaque model-session passthrough |
| Model-session intent | `POST /models/session/intent` | Requires a valid `Copilot-Session-Token` header |
| Auto selection | `POST /auto` | Account and feature availability remain upstream-authoritative |

Other client-integration surfaces are documented in the README. They do not
change the inference contracts described here.

## Audio transcription compatibility

`POST /v1/audio/transcriptions` accepts the OpenAI multipart request shape and
uses the gateway's normal inference authentication. The required `file` and
`model` fields are validated locally. The OpenAI Whisper alias uses the model
in **Settings → Speech transcription**. The README lists the current model
IDs. Exact IDs work only for the selected provider; unsupported IDs receive
an OpenAI-shaped `400`.

- Groq receives other multipart fields unchanged. JSON, text and verbose JSON
  come from Groq; SRT and VTT use Groq segment timestamps.
- With Google Gemini, the gateway sends the recording
  inline to `generateContent` and converts the transcript to the requested
  format, using Gemini word timing for subtitles. For `verbose_json` use a
  PCM WAV file with `timestamp_granularities[]=word`. The gateway measures
  duration from PCM frames and returns timed words, not Whisper decoder
  statistics. Gemini rejects unsupported parameters such as `prompt`,
  `temperature` and `stream=true` with a `400` naming the field.

Routing telemetry identifies the selected provider and model, not the audio.

`generateContent`, `streamGenerateContent`, and `countTokens` are supported
public Google actions on each listed route prefix. Count requests return
`totalTokens` through native counting when available or the local estimator and
never dispatch generation. A missing action suffix or any other suffix returns
a local Google `400` before body parsing or upstream dispatch. Ordinary request,
authentication, console, and Sentry diagnostics use the Google route template
instead of the model/action segment, and debug logging does not inspect bodies
for unsupported actions.

## Decisions and Images compatibility

`POST /v1/decisions`, `POST /v1/images/generations`, and `POST /v1/images/edits`
forward Copilot's native Decisions and Images APIs. A Decisions request
evaluates one `input` against named `predicate`, `choice`, and `score`
questions and returns structured `answers`. Images requests return base64
image data in `data`, with native `usage` and Copilot `copilot_usage`. Neither
is a chat API, so the gateway never translates them to or from Chat, Responses,
Messages, or Google requests.

Local validation is limited to routing needs and to checks the upstream service
rejects with a bare `Bad Request`. Every route requires a non-blank `model`.
Decisions also requires a nonempty `questions` array whose entries are objects
with non-blank `type` and unique non-blank `name` values. Image edits accept
JSON or `multipart/form-data`; any other content type receives a local `400`.
Failures return a local `400` naming the field. Multipart uploads are parsed
only to read `model` and are forwarded byte for byte with their original
boundary. JSON fields are forwarded unchanged. The exception is image model
routing, which only ever changes `model`. An image model chosen in dashboard
settings serves every image request while a live catalog lists it with the
requested route. Otherwise routing is automatic: requests keep their model,
except that the OpenAI image model name Codex's built-in image tool always
requests, which Copilot does not serve, resolves to the first live model that
advertises the requested route while no live catalog lists that name. A routed
JSON request changes only its `model` value; a routed multipart edit is
re-encoded under a new boundary with the new `model` part, keeping each
upload's bytes, file name, and type. Request logs show both names. The upstream
service validates prompts, image references, options, streaming, and its edit
size limit.

Endpoint authority follows live metadata. When the selected account's model
record omits the requested route from `supported_endpoints`, the gateway returns
a local `400` with `model_not_supported` before dispatch. Any other model absent
from every live catalog, including Codex's image model name when no live model
advertises the route, is still forwarded, and the upstream service decides.
Successful response bytes and content type are returned unchanged, including
the upstream `model` value and decimal spellings. Reported input and output
tokens count toward gateway usage, and attempts appear in LLM Debug without
replay; binary multipart uploads are recorded by size only. Generic discovery
follows the picker flag, which currently hides these models; Copilot catalog
requests list them without long-context aliases. Model redirects, fallbacks,
replacements, and custom providers do not apply.

## Model discovery and endpoint routing

Discovery preserves current upstream metadata, then adds configured aliases,
reasoning-effort variants, redirect sources, virtual entries, and custom
provider entries. Visibility is still constrained by live account catalogs,
model policy, account health, and per-account routing configuration.
An omitted model-picker flag is visible; only explicit `false` hides a model by
default. Copilot catalog requests carrying `Copilot-Integration-Id` or
`Copilot-Harness-Id` also include picker-hidden utility rows. Google discovery
adds callable `models/<id>` entries under `models` while preserving `data`.
Reserved characters in the ID are percent-encoded in the resource name so
namespaced custom models round-trip through SDK detail and generation calls.

Advertised custom chat models and aliases are reachable through Chat,
Responses HTTP and WebSocket, and Google generate/stream adapters. Responses
requests send Codex tool declarations, including `additional_tools` namespaces
and freeform tools, as ordinary Chat functions, then restore each returned call
to its declared name, namespace, and type. Responses compaction remains outside
custom-provider chat dispatch, while custom Google counting remains local and
generation-free.

Routing resolves the requested alias, effort, and redirect before selecting the
final upstream protocol. Selection then follows these rules:

1. prefer the caller's native dialect when the selected model advertises it,
   except when an advertised alternative preserves otherwise lost attachments
   or exact signed native reasoning;
2. prepare a detached candidate for each advertised dialect, repairing,
   textualizing, or omitting target-incompatible optional concepts;
3. rank candidates using native preference, bounded translation cost, request
   content, and advisory findings, then dispatch the exact evaluated payload;
   and
4. return a local protocol-native `400` with
   `endpoint_translation_unsupported` only when no endpoint is advertised or
   adaptation leaves no meaningful request.

Translation findings are bounded telemetry, not source-schema rejection gates.
Required tool-call/result association, schema repairs, generated IDs, media,
reasoning, and terminal state are request-local, deterministic, and do not
mutate the caller or sibling candidates.

Native Responses attachments are normalized once before HTTP or WebSocket
dispatch, using the same resource cache as evaluated alternatives. Synthetic
WebSocket warmups do not fetch attachment URLs. Chat/Messages translation
preserves supported tool-result images and PDFs; custom providers do not inherit
Copilot-only PDF degradation. Interleaved or redacted Anthropic content uses an
opaque native-content envelope in `reasoning_opaque` for exact ordered replay.
This includes signature-only thinking. When Messages is unavailable, other
dialects retain readable projections and omit the gateway-specific envelope
instead of forwarding it as an upstream encrypted identifier.

Compaction selects an advertised endpoint, including Messages-only models,
aggregates final summary text, and returns a failure for empty, failed, or
truncated generations instead of issuing a replacement compaction item.

Codex remote compaction sends an ordinary Responses request that ends with a
`compaction_trigger` item and accepts exactly one `compaction` output item.
Native Responses models receive the trigger unchanged. Messages and Chat
routes replace it with the gateway summary request, keeping instructions,
tools, and history while disabling tool calls, then return the validated
summary as one proxy-generated compaction item over HTTP or WebSocket.
Later turns restore that summary as a user message, the role Codex gives its
own local compaction summary. After a mid-turn compaction the summary is the
final input item, and an assistant summary would be sent as prefill.

Google-style generation uses the same endpoint authority after lossless Google
to Chat normalization:

<!-- compatibility-contract:google-routing:start -->
| Google request condition | Selected result |
| --- | --- |
| Ordinary text with Chat advertised | /chat/completions |
| Non-Anthropic, Chat unavailable; Responses and Messages advertised | /responses |
| Anthropic, Chat unavailable; Responses and Messages advertised | /v1/messages |
| Messages-only and lossless | /v1/messages |
| Chat-only | /chat/completions |
| Legacy omitted endpoint metadata | /chat/completions |
| No compatible advertised endpoint | endpoint_translation_unsupported |
<!-- compatibility-contract:google-routing:end -->

The `ws:/responses` value in a gateway model listing describes the gateway's
local compatibility transport and does not promise direct upstream WebSocket use.

### Cross-model coding harnesses

The client dialect and selected model are independent. Codex Desktop and Codex
CLI can send Responses requests for a model that advertises only Messages;
Claude Code can send Messages requests for a model that advertises Responses
or Chat. The gateway translates requests and returns the caller's dialect.

For Responses-to-Messages routing, ordinary functions, namespace members, custom
tools and client-side tool search receive reversible Anthropic tool names. Tool
definitions are collected from `tools`, `additional_tools` and prior
`tool_search_output` items, retaining namespace instructions. Custom tools use
an object with an `input` string;
returned calls recover their original kind, namespace, name and raw input.
Tool-search calls retain object arguments, discovered tools remain callable on
the next turn, and paired results retain call IDs and supported images/files.
Custom grammar instructions are carried in the tool description; this does not
provide provider-side constrained grammar decoding.

If a Messages model rejects forced `tool`/`any` selection with the recognized
unsupported-choice error, the gateway uses its one compatibility retry with
automatic selection and an instruction retaining the requested tool intent.
Tool definitions, history and parallel-call controls remain intact. Selection
is advisory on that retry because the provider cannot enforce the original
forced choice. Other errors and exhausted retry budgets retain their normal
error behavior.

Claude thinking and redacted-thinking history produced by this bridge travels
in a versioned, model-bound envelope under Responses `encrypted_content`.
Only recognized envelopes for the routed model are restored as Anthropic
blocks. The tag identifies the encoding, not trusted or authenticated content;
the upstream provider still verifies its signatures. The native Responses
candidate removes these envelopes while retaining readable summaries.

Gateway-managed web search on this bridge returns every round, not only the
last one. Each earlier round's thinking and text become reasoning items and
`commentary` messages, and each managed call becomes a completed
`web_search_call` (`ws_` plus the tool-use ID) showing its query or opened
page. For structured or cited results, `action.sources` lists the source URLs;
descriptions and cited context stay in tool history. The call's
`encrypted_content` holds the exact Messages `tool_use` and
`tool_result` the loop sent, under the `capi_anthropic_web_search_v1:` tag, so
a later turn rebuilds the same assistant and user turns: parallel calls stay
in one assistant turn with their results together in the next user turn. A
request without tools of its own declares the replayed search tool, owned by
the gateway, because the Anthropic Messages API rejects tool history in a
request that declares no tools.
The state is written and read under one 4 MiB limit. A result too large for it
keeps its beginning and a truncation note, so the call still replays; Messages
may then drop the thinking that followed the full result in that turn.
A `web_search_call` without this state keeps its previous text handling.
Native Responses restores the state as the `function_call` and
`function_call_output` the loop sent, and writes the same state while
Intercept is on, when the gateway runs hosted `web_search` itself so each
search is a separate upstream round.

Developer and system input messages that precede the model's first answer
form the Messages `system` prompt. Codex adds developer messages later in a
thread when permissions, the sandbox, the model or the collaboration mode
change. Once the model has answered, such a message stays at its position as
user-turn text in a `<system-reminder>` block, after any tool results of that
turn, so the system prompt and the cached prefix do not change mid-thread.

For Messages-to-Responses/Chat routing, system and developer instructions retain
their roles and position. Request effort and structured output are translated.
Claude's `DeferredToolPlaceholder` sentinel is omitted while discovered real
functions are exposed eagerly; tool references retain their names in textual
context. Tool errors preserve their content and media with an explicit error
marker, while their delivery is recorded as complete. Native Claude signatures
are not forwarded as GPT opaque reasoning state.

HTTP and WebSocket clients receive matching Responses item lifecycles,
including function arguments and custom-input events. WebSocket continuation
restores the available tools and original call types from the connection's
history. The Messages upstream call is currently buffered before those events
are emitted; this provides protocol compatibility rather than incremental
upstream token delivery.

Installed-client inspection and local acceptance on 2026-09-24 covered Codex
Desktop Appx `26.915.4065.0` with sidecar `0.155.0-alpha.9.2`, Codex CLI `0.149.0`,
and Claude Code `2.1.281`. Both Codex binaries completed custom execution and
client tool-search workflows over HTTP and WebSocket through the gateway and a
local Messages mock. Claude Code completed a tool-search, MCP-tool and final
response workflow through the gateway and a local Responses mock, including
fragmented arguments and reasoning replay. These tests prove actual client
consumption of the translated protocol; provider availability remains subject
to the live model catalog and account.

Live synthetic checks on the same date also completed translated tool-call and
tool-result workflows against GPT and Claude. The original per-turn control
shape passed Claude schema validation after normalization. A separate forced
choice probe confirmed the targeted error and a successful automatic-selection
retry. History-only custom calls/results without current tool definitions were
accepted by the checked Claude provider. These checks did not execute external
tools, replay private conversations, or deploy the worktree.

## Responses accepted, normalized, rejected, and local fields

Native Responses preparation preserves the caller's detached JSON surface,
including future top-level fields, input items, tools, state/context fields, and
extensions. It overrides `store` to `false` and applies only target-required
normalization and hostile-serialization guards. The prepared source remains
separate from the final wire object.

Normalized behavior includes:

- immutable request snapshots at the public boundary;
- `reasoning.effort: "none"` removing reasoning summaries and encrypted
  reasoning inclusion, while enabled reasoning receives compatible defaults;
- duplicate encrypted-reasoning include entries collapsing to one;
- function schemas receiving nonmutating recursive compatibility repairs;
- compatible JSON-object and JSON-schema normalization without a permanent
  known-tool blocklist;
- output limits below the upstream floor being raised to the supported floor;
- `context_management: null` and unsupported sampling fields being omitted when
  required by model configuration; and
- `store: false` remaining stateless while compatible future state/context
  controls remain available to native Responses transport.

Invalid JSON, a missing model, hostile values that cannot be detached or
serialized, and a post-adaptation request with no meaningful input remain local
errors. Unknown optional items, tools, reasoning records, references, malformed
call history, media, and structured controls otherwise degrade best effort on
Chat or Messages fallbacks. Advertised candidates are fully adapted before
selection; unadvertised candidates do not perform attachment I/O.

Local Responses fields and behavior include compatibility compaction, payload
size recovery, media normalization, WebP conversion where required, and the
connection-scoped WebSocket continuation described below. These local features
do not imply upstream stored-response support.

### Codex collaboration messages

For Copilot Responses requests, the gateway adapts Codex collaboration v2 tools
whose `message` schema requests `encrypted: true`. Copilot reserves the original
`collaboration` namespace schema, so the gateway uses an unused
`copilot_collaboration` namespace upstream with ordinary string messages. It
restores the client namespace and adds `encrypted_function_args: []` to the
corresponding plaintext calls in JSON and streamed responses. Codex requires
that explicit empty list to keep agent messages as text on the next turn.

This translation covers top-level tools, `additional_tools`, named tool choices,
and replayed function-call namespaces. Tool arguments, call IDs, existing message
bodies, and caller objects remain intact. Custom-provider dispatch is unchanged.
An explicit upstream encrypted-argument list is preserved, never relabeled as
plaintext.

Codex delivers initial subagent tasks, followups, and agent results as
`agent_message` input items. On Responses-to-Messages and Responses-to-Chat
routes, the gateway translates their readable content into user-context
messages in place, preserving text and supported attachments. The task/sender
envelope already carried in the text is retained; author fields never promote
it to a system/developer instruction. Internal IDs are not added to prompts.
Initiator headers still use the original Responses source, and native Responses
input and WebSocket continuation snapshots retain their original items.

An `encrypted_content` block inside an agent message cannot be translated.
Messages and Chat candidates are rejected rather than dispatching a placeholder
or a partially readable task. Native Responses remains available when supported.

This prevents new collaboration messages from depending on provider encryption
state. It cannot decrypt encrypted messages already in a conversation. If an old
conversation receives `Encrypted function output content could not be decrypted
or decoded`, restarting the client or retrying the same history does not remove
those messages. Continue through a backend that can read the original ciphertext,
or start a fresh task with a verified plaintext handoff. The gateway does not
silently delete agent messages or substitute ciphertext for their contents.

## Messages body, header, and count-tokens behavior

Messages inference requires a non-empty `model` and at least one usable message
after tolerant sanitization. A literal `max_tokens: null` is treated as absent;
when the selected target needs a limit the gateway derives one. Token counting
requires `model` and usable messages but not `max_tokens`. The native body uses
a clone-and-denylist boundary: compatible plain JSON fields and nested content
are preserved, including system blocks, text, image, document, thinking,
tool-use, tool-result, cache-control, fallback-credit, effort, compaction, and
future provider fields. Gateway-only helper fields are removed.

Messages normalization includes:

- retaining usable content, tool history, future roles/blocks, metadata, output
  configuration, and media without mutating the caller's body;
- moving supported current-turn system/developer `output_config` controls to
  request defaults, beneath explicit request-level controls, and removing the
  unsupported message-level field; timing-only/empty control carriers are
  consumed while instruction text and nested tool arguments remain intact;
- detecting tool continuations before trailing instruction/control messages so
  their initiator remains `agent` on all translated endpoints;
- adapting tool input schemas with root `oneOf`, `anyOf`, or `allOf` through a
  referenced definition, retaining the complete validation body, branch
  constraints, definitions, resource scopes and recursive references; tool
  names and call arguments keep their original shape;
- reducing every ephemeral `cache_control` object to `type` plus a valid `5m`
  or `1h` TTL;
- filtering, trimming, and deduplicating `Anthropic-Beta` per token;
- forwarding a valid inbound `anthropic-version`, or using `2023-06-01` when
  absent;
- forwarding a valid `X-Model-Provider-Preference`; and
- preserving valid sampling and effort controls for upstream model/provider
  handling.

Root tool-schema composition is normalized at the final Messages serialization
boundary, covering native and translated inference, retries and token counting.
Ordinary schemas and opaque example/default values are unchanged. Explicit
Draft 4/6/7 schemas use `definitions`; newer schemas use `$defs`. This avoids
the provider's top-level composition rejection without flattening alternative
branches or adding a wrapper field to the tool's arguments.

An interrupted Responses continuation can end in an assistant `thinking` block
with no answer or tool call. Messages dispatch removes only this unfinished
terminal reasoning suffix, dropping emptied assistant records and preserving
readable orphaned thought as labeled continuation context. Partial assistant
text remains available, with a user continuation marker when needed to avoid
unsupported assistant prefill. Earlier thinking-only turns, completed signed
thinking, tool-call/result pairs and request-level thinking settings are
preserved. System/developer updates do not hide an unfinished terminal suffix.

Before each Copilot inference, control-plane or model-catalog network attempt,
including retries and LLM Debug replay, the gateway applies the header allowlist in
`src/services/copilot/copilot-request-headers.ts`. It retains the gateway's
authentication, API version, integration, session, request identity, supported
attribution and native Messages headers. Arbitrary client headers, cookies,
client API keys, Anthropic browser-access controls and SDK telemetry headers
are omitted. LLM Debug records the filtered headers actually sent upstream.
Custom providers and MCP web search keep their separate header policies.

`Anthropic-Beta` has a separate, exact, case-sensitive allowlist based on
`pkg/llmapi/messagesapi/beta_headers.go` in the Copilot backend, reviewed at
`090bcefa58e6f5afd8a7f8aca9ce0b0accee1619` on 2026-09-09. Only entries with
`BetaHeaderAllow` pass through. Unknown, obsolete and unsupported flags are
dropped; an empty result omits the header entirely. The two documented aliases
`tool-search-tool-2025-10-19` and `tool-examples-2025-10-29` become
`advanced-tool-use-2025-11-20`, then values are deduplicated. This preserves
Claude Desktop tool-search requests without sending the flag Copilot rejects.
Local `context-1m-2025-08-07` model-variant routing happens before filtering;
the obsolete flag itself is not forwarded. Copilot remains responsible for
model/provider availability and any model-required beta injection.

Maintain the two allowlists against backend header consumers and the beta
registry when updating Copilot compatibility. The reference audit also used
Copilot CLI runtime `9baf312c79b58467f3aa1d52a989136458c9eeef`, Copilot docs
`f5b4fdd587200777918ad93fe84acedc7266357d`, and the local non-Git integration-docs
snapshot. Beta normalization used for local routing is intentionally separate
from this Copilot-only outbound policy.

Malformed JSON, missing required routing fields, a message list with no retained
usable entry, or hostile object shapes receive an Anthropic-shaped local error.
Messages, Chat, and Responses candidates are prepared independently; selection
uses the evaluated candidate and does not force Chat parallel tools, Responses
sampling defaults, or target controls not supplied by the request.

For Copilot models, `/v1/messages/count_tokens` calls the upstream native token
counter with the normalized model, messages, system prompt, tools, tool choice,
media context, version, beta, provider preference, affinity, and cancellation
context. An extension-rich request that cannot use native counting falls back
to the local estimator rather than generation; it never returns a constant
count. Configured custom chat providers use the same completed Chat candidate
for local estimation.

## Chat compatibility behavior

Chat prepares one detached source snapshot and separate native Chat, Responses,
and Messages candidates. It tolerates future roles, scalar/null/singleton
content, incomplete or interleaved tool history, legacy functions, arbitrary
tool choice, future parts/tools, reasoning, structured output, sampling, stop
controls, and attachments. Target adapters associate calls/results once,
generate collision-safe request-local IDs when needed, repair schemas
recursively, and preserve native JSON where possible.

Only malformed JSON, a missing model, no usable messages, hostile values, or a
post-adaptation candidate with no meaningful request are hard local failures.
Native preference and translated cost determine selection; the exact evaluated
candidate is dispatched, with resource transforms such as attachment inlining
performed only for the chosen advertised path.

## Streaming and WebSocket termination and continuation semantics

Chat streams end with `[DONE]`. Responses streams preserve named events and
Responses streams do not add `[DONE]`. Messages streams preserve Anthropic
event names and ordering. Messages streams remove the trailing bare `[DONE]`
that the upstream compatibility layer may append after `message_stop`.

Every committed dialect has one terminal owner. Successful completed and
incomplete terminals remain successful; received failed/error terminals remain
visible without a conflicting second terminal. Partial output is retained.

Responses turns that wait for a buffered upstream result (Messages and Chat
translations, compaction triggers, and gateway-managed web search) keep
clients from timing out. Codex abandons a stream after five minutes without an
event and does not count SSE comments or WebSocket pings, so over HTTP a result
that misses the preflush window announces its response with
`response.created` and then sends `response.in_progress` every 15 seconds; the
result completes that response. Over WebSocket the turn sends
`response.in_progress` frames that name no response, so model fallback,
interruption, and continuation are unchanged.

<!-- compatibility-contract:stream-behavior:start -->
| Surface | Behavior |
| --- | --- |
| Messages handled HTTP failure | exactly one dialect-correct error outcome after closing open blocks; preserve partial output and the owned upstream failure representation when present (invalid_request_error, authentication_error, permission_error, not_found_error, request_too_large, rate_limit_error, api_error) |
| Synthetic Responses-from-Messages failure | error then response.failed |
| Native Responses terminal families | preserve response.completed, response.incomplete, response.failed, and error terminal objects in their established protocol representation; exactly one terminal |
| Committed Chat stream failure | preserve emitted partial chunks, then emit one Chat error event and one [DONE]; no writes after abort |
| Source end and abort | clean EOF without a terminal synthesizes one dialect-local failure; abort or detach emits nothing further |
<!-- compatibility-contract:stream-behavior:end -->

Committed non-abort failures emit one dialect-correct failure outcome; Chat also
emits exactly one `[DONE]`. Messages closes open thinking/text/tool blocks before
its error. Responses local/source-end failures emit `error` then
`response.failed`; upstream terminal objects are preserved as the established
protocol representation permits. Clean source end without a terminal fails
once, while abort or detach performs no later write or report. A received HTTP
failure body follows the exact passthrough policy below rather than an
independent stream reserialization rule.

A logical routed call shares a maximum of three upstream sends. One closed
classifier may claim one same-account, same-session compatibility retry before
output for encrypted compaction, tool choice without tools, unsupported
temperature/top-p, or invalid thinking signatures. Unknown validation failures,
WebSocket sends, and continuations after output are never compatibility-retried;
the final attempt alone owns any failure body.

Copilot rejects Claude thinking that another model signed, as after a
conversation switches Claude models, and signatures are scoped to the provider
deployment that served them, so a pool that moves a conversation to another
account can also see them rejected. Factory Droid keeps signed thinking across
both moves. The gateway records which model and account produced each thinking
signature it relays (digests only, in memory, bounded). The invalid-signature
retry keeps the blocks the requested model signed on the answering account and
rewrites the others as `<thinking>` text, the form Droid itself uses for
thinking it cannot replay; redacted thinking from another source has no
readable form and is omitted. If that source signed every block, all readable
thinking becomes text. After a retry that rewrote another model's thinking
succeeds, later sends rewrite that model pair's thinking before dispatch, so
the conversation does not fail once on every turn.

The Responses WebSocket accepts JSON text frames with
`type: "response.create"` or `type: "response.interrupt"`. Binary frames, invalid
JSON, unsupported message types, and invalid initiators receive recoverable
error frames while the socket remains open. `stream: false` is coerced to the
streaming transport. A visible `response.incomplete` is a valid terminal, and
`response.processed` is not treated as a create request.

An interrupt requires the exact connection-local `response_id` and
`mode: "discard_partial_items"`. An active target receives
`response.interrupt.accepted` before a `response.incomplete` terminal with
`incomplete_details.reason: "interrupted"`; unfinished output items are excluded,
while completed items remain available for `previous_response_id` continuation
on the same connection. Interrupting an already completed response is an
idempotent acknowledgment; an unknown ID receives `response.interrupt.failed`
with `response_not_found`. The control frame starts no additional inference or
LLM Debug capture.

Successful Responses WebSocket turns can create snapshots for continuation.
Only response IDs issued on the current WebSocket connection are valid. A stale
or external ID returns `previous_response_not_found` without echoing that ID.
The client may then replay full history. Omitting `previous_response_id` starts
a new local thread; a successful continuation merges the stored completed turn
with new input and removes the continuation field before the stateless upstream
call. Snapshots are cleared when the connection closes and are never persisted.

Per-turn WebSocket envelopes accept typed attribution and initiator metadata.
Only allowlisted attribution headers are used; authentication, cookies, session
secrets, and arbitrary envelope headers are ignored. Safe response-assignment
and quota metadata may be attached only to eligible events before processing
moves past the terminal frame, without changing event order or body content.

## Multi-account and session-token constraints

Identified conversations retain a permanent SQLite account assignment, keyed by
the established effective session/thread affinity (including Codex parent forks).
Until percentages are explicitly saved, new ownership records use the existing
equal rendezvous choice. After activation, new records use smooth weighted round
robin among positive-share accounts eligible for the final model. The scheduler
is model-specific; each conversation has one owner and a last admitted model.
When inference changes models, an eligible existing owner is preferred even at
0%. If it cannot serve the new model, positive-share eligible accounts are
scheduled and the owner/model update commits atomically. Before activation,
reassignment uses equal rendezvous selection. Same-model failures retain the
owner; an endpoint change alone does not reassign it. Eligibility
comes from the raw current model catalog plus operator routing policy.

Codex sends an agent tree's root thread as `session-id` and the requesting
thread as `thread-id`, in headers and `client_metadata`. A Codex subagent or
fork owns an assignment under its `thread-id`, and a request records only its
own thread. A `thread-id` header outranks body metadata: fork metadata naming a
different thread is ignored, and fork metadata without `thread_id` keeps the
header's thread. Its first assigning request inherits the owner of its fork
parent, or else of the root, when that account serves the requested model,
without consuming a scheduler turn. When that account is healthy but does not
serve the model, or nothing is recorded yet, the thread receives an assignment
chosen like a new conversation. Before percentages are saved, a thread leaving
an inherited account hashes as its own `thread-id`, while one whose ancestry has
no record keeps the inherited identity's earlier choice. Later turns and forks
of the thread resolve through that record; a fresh subagent without
`forked_from_thread_id` starts from its agent tree's root, which for a subagent
of a user fork is that fork. A pin or recognized session issuer takes
precedence over an inherited owner. Requests that name no model, such as
Copilot session or Auto calls, use a thread's existing assignment but never
start one. A disabled, deleting or unhealthy inherited account still rejects a
thread that has no assignment of its own.

Codex memory consolidation sends `request_kind: "memory"` inside
`client_metadata["x-codex-turn-metadata"]` while reusing the chat's session and
thread IDs. These requests use a domain-separated digest of their requesting
thread for account ownership, upstream session IDs and stored model-fallback
state. The identity is stable across jobs, retries and HTTP/WebSocket transport
changes, and it does not inherit the chat's or fork parent's owner. Other
request kinds, including `turn`, `prewarm` and `compaction`, retain ordinary
conversation routing. A WebSocket continuation cannot change between memory
and conversation scope by replacing or omitting the request-kind metadata.
Explicit Claude/Copilot affinity headers still take precedence.

Older account assignments acquire model provenance on their first inference
after upgrading. That inference keeps an eligible owner or attempts the same
reassignment, including chats previously bound to an incompatible account by
memory work. A failed allocation leaves the previous account and model intact.
Discovery calls and already-admitted dispatches do not overwrite the last
model. This prevents a delayed send from undoing a more recent model switch.

In multi-account mode, affinity is necessary but not sufficient for session
continuity. Account-binding control-plane calls and inference resolve or reserve
the same durable owner before endpoint selection. A session token is forwarded only when
its bounded issuer subject matches the selected account's bounded current
issuer identity from authenticated user discovery (`analytics_tracking_id`),
with legacy bearer `tid` assignments retained as a fallback. A recognized issuer
can seed a missing assignment even at 0%. A contradictory stored owner or an
explicitly pinned account unavailable for the requested model rejects locally.
Model switches drop incompatible model-scoped session tokens under the existing
validation rules. An unrecognized/malformed inference token is still
omitted under the existing compatibility rules. Calls without affinity retain
conservative first-eligible selection and the existing issuer checks. No raw
session-token-to-account map is stored.

`POST /models/session` creates or refreshes a model-scoped session and may
receive an existing `Copilot-Session-Token`.
Acquisition preserves caller-supplied model hints and additive options; a
missing body retains the Auto default. Refresh remains token-only.

`POST /models/session/intent` requires that header. `POST /auto` accepts its
typed selection body but remains
subject to upstream account and feature availability. Model policy and session
operations are routed account-aware; they are not broadcast to every account.
Complete parseable Auto and intent records are forwarded without projecting
away future fields. Initial account selection may use bounded session-token
issuer proof, then endpoint evaluation, dispatch, and any retry share the same
request-local numeric pin backed by the durable conversation assignment.
Model-policy calls honor recorded owners. Local count/warmup probes may preview
a different-model replacement without allocating or updating the record.
WebSocket model switches use full replay; a `previous_response_id` continuation
must still match its response snapshot's model. Account reassignment does not
make opaque upstream compaction or reasoning state portable.
Percentage edits affect new allocations only;
0% does not disable existing owners. Clients without a stable affinity key and
dormant predeployment conversations cannot obtain retrospective ownership guarantees.

The session token is an opaque secret, not gateway authentication, and the
gateway never stores it in the main database. Ordinary logs, telemetry, and
Sentry redact `Copilot-Session-Token`. Administrator-only LLM Debug retains the
value in raw captures in the private cache database until they expire. Native
database downloads contain all secrets stored in the main database, but never
the cache database. Inference requires both bounded model matching and, in multi-account
mode, bounded issuer proof for the selected account. A mismatch, unknown proof,
malformed token, or model redirect prevents forwarding. Refresh and intent
calls with a token require the same issuer proof and otherwise return a fixed
secret-free local continuity error without an upstream send. Single-token mode
retains the existing model-scoped forwarding rules because no cross-account
replay is possible.

<!-- compatibility-contract:session-token-privacy:start -->
| Surface | Behavior |
| --- | --- |
| Administrator-only LLM Debug | session token value is retained in raw captures in the private cache database until they expire |
| Ordinary handler logs | session token value is redacted |
| Database export | complete main database, including secrets; session tokens are never stored there, and the cache database is not exported |
| Inference forwarding | multi-account mode also requires issuer proof for the selected account |
| Token-required control plane | issuer mismatch or unknown proof is rejected locally without upstream send |
<!-- compatibility-contract:session-token-privacy:end -->

## Intentional gateway extensions

The gateway intentionally provides behavior beyond a transparent upstream
proxy:

- local HTTP-backed Responses WebSocket transport and current-connection
  snapshots;
- Responses compatibility compaction and oversized binary-payload recovery;
- media normalization, including WebP conversion where the selected upstream
  path requires it;
- MCP-backed web search loops on compatible fallback paths;
- model aliases, effort variants, redirects, and operator routing controls;
- per-model forced system prompts and omitted reasoning efforts;
- OpenAI-compatible custom chat and embedding providers;
- cross-dialect OpenAI, Anthropic, and Google-style compatibility routes; and
- client-integration surfaces for Claude Code and Codex workflows.

These extensions preserve public protocol framing, but their local state does
not become upstream state. Custom providers also remain limited to their
configured protocol families.

A forced system prompt belongs to the model ID a request asks for, matched
exactly, then without an effort suffix, then by its normalized name; redirect
and fallback targets keep the requested model's prompt. Chat Completions and
translated Google requests receive it as the first system message, Messages as
the first `system` block, and Responses as the start of `instructions`.
With **Force append**, Chat Completions prefixes the first existing system
message (or developer message if no system message exists), Messages prefixes
the existing `system` string or first text block (or a system/developer turn
when the top-level field is absent), and Responses prefixes
`instructions` or the first system/developer input message if instructions are
absent. Existing message roles, other prompts, and block metadata are retained.
If no system instructions exist, a prompt is created. In legacy single-prompt
settings, Force append and clearing other system prompts are mutually exclusive.
Responses compaction places it before the gateway summary instructions, and
Messages token counting includes it. Clearing other prompts removes the
client's system and developer messages, Messages `system` content, and
Responses `instructions`, but never the gateway's own summary instructions.
WebSocket turns apply the current setting to each upstream copy, so stored
continuations keep the client's instructions; a continuation that omits
`model` uses the model its conversation requested. Claude permission-review
classifier requests keep their policy prompt.

Model Settings can also save an ordered `systemPromptOverrides` array. Rules
run from top to bottom, and each receives the previous rule's result:

- `clear` removes system/developer messages and top-level instructions, then
  optionally installs `prompt`. An empty prompt clears without adding one.
- `append` prefixes `prompt` inside the existing instruction message/string or
  first text block. It creates a system prompt if none exists.
- `replace` uses literal, case-sensitive `find` and `replacement` strings to
  replace every match in all system/developer text fields and blocks. An empty
  replacement deletes matched text. It never edits user, assistant, or tool
  content, and matches do not span separate content blocks.

Each rule has one mode; multiple rules of the same mode are supported. For
example, two append rules are both executed, so the later prefix appears above
the earlier one. Replacement strings such as `$&` stay literal, and whitespace
is preserved. A chain supports up to 32 rules and 200,000 total configured text
characters. Requests exceeding 2,000,000 added characters during execution
receive a client error before the oversized result is allocated.

The dashboard uses numbered configurations with mode descriptions and
add/remove/reorder controls. Legacy prompts remain compatible; editing a legacy
separate-message prompt shows its `prepend` mode as **Add separate prompt**.
Saving a new chain clears the legacy fields; an empty array or null removes all
prompt overrides. Request logs contain modes and counts without prompt text.
WebSocket continuations retain original client instructions and use current
rules on each upstream copy. Compaction transforms configured prompts and client
instruction history before reattaching the unchanged gateway summary prompt.

An omitted reasoning effort belongs to the model ID that receives the upstream
request, so it also applies when a redirect or fallback sends another model's
request there. Messages requests lose `output_config.effort`, including
per-turn controls, and `output_config` itself when no format or task budget
remains; Chat Completions requests lose `reasoning_effort`; Responses requests
lose `reasoning.effort` and receive no gateway reasoning defaults. Thinking
budgets, reasoning summaries, and output formats are unchanged, and discovery
lists no effort options or `model:effort` variants for the model.

Platform compatibility also includes explicit-origin CORS only for approved
inference methods and paths, including the normal Anthropic/OpenAI/Google
browser SDK headers. The public Nginx template forwards OPTIONS to that origin
policy and publishes Google generation, model details/policy, and Auto/session
routes through narrow locations. Provider replay stays on the recorded
configured destination with fresh credentials; deleted or changed destinations
return a local error instead of falling back to Copilot.

Other platform compatibility includes optional `COPILOT_PUBLIC_BASE_URL` callback origin
selection with trusted-peer forwarding fallback, and transparent provider
proxy authentication through the dedicated `x-copilot-gateway-key`. Provider
authorization and API-key headers remain upstream credentials and the dedicated
gateway header is removed before forwarding. Peripheral routes with required
JSON readers return fixed parse-only `400` responses before side effects;
bodyless worker registration and permissive session PATCH behavior remain.

When inlining is required, Chat image URLs, Responses `image_url` and
`file_url`, Anthropic URL image/document inputs, and Google `fileData.fileUri`
all use the same unrestricted HTTP(S) recovery authority. Loopback, private,
link-local, intranet, literal-IP, metadata-style, userinfo, and redirected
destinations are not filtered. Parseability, caller abort, timeout, byte and
redirect caps, media conversion, URI-free diagnostics, and per-attachment
degradation remain enforced.

<!-- compatibility-contract:attachment-url:start -->
| Surface | Behavior |
| --- | --- |
| Runtime-valid absolute HTTP(S) attachment/file URL | fetchable without destination, DNS, IP, userinfo, or redirect-target filtering; caller abort, timeout, byte, and redirect limits remain |
<!-- compatibility-contract:attachment-url:end -->

## Upstream error passthrough, request/header privacy, and LLM Debug

A received final non-empty upstream HTTP failure body is returned unchanged to
the client with its upstream status and content type. Equality includes JSON,
non-JSON, leading/trailing whitespace and CRLF, and binary bytes as the target
dialect permits. The same owned body representation is intentionally attached
to ordinary error logs and Sentry.

<!-- compatibility-contract:error-envelope:start -->
| Surface | Behavior |
| --- | --- |
| Final non-empty upstream HTTP failure | exact response body in normal client, ordinary logs, and Sentry; preserve upstream status and content type |
| Local, empty-body, unreadable-body, or transport-only failure | use the existing dialect/protocol-shaped proxy-authored fallback |
<!-- compatibility-contract:error-envelope:end -->

Local, empty-body, unreadable-body, transport-only, source-end, and abort cases
continue to use their existing protocol-shaped proxy fallbacks and do not
fabricate upstream bytes. The approved raw material is only the received final
upstream response body. Request bodies, prompts, credentials, session tokens,
request and response headers, beta values, attachment URLs, and encrypted reasoning
keep their established ordinary client/log/Sentry
controls. Header allowlisting and recursive scrubbing remain independent of
body forwarding.

Administrator-only LLM Debug stores raw request and response attempts in the
gateway's cache database (`copilot-api-cache.sqlite` beside the main database),
including credentials and secret-bearing fields. Captures never enter the main
database, database exports, or application backups. Captured
body text and headers are not filtered. Successful captures expire ten minutes
after request start; failed, aborted, and interrupted captures expire after one
hour. Explicit protocol failures inside HTTP 200 JSON or SSE responses count as
failures. There is no count or memory limit; when the cache database passes
5 GB on disk, its oldest records are removed first, so retention can end early
only then. Captures survive a restart until they expire; a capture still in
progress when the gateway stopped is shown as interrupted. Manual clear removes
all captures.
Replay requires a complete eligible capture and obtains fresh credentials.
Raw captures can contain sensitive values. Final upstream
HTTP failure bodies retain their separate passthrough contract above.

The administrator database download is a complete, unencrypted `.sqlite` file.
It includes stored credentials and history, requires the current administrator
password as well as session/CSRF/Origin checks, and excludes process-local
captures. See the [storage runbook](sqlite-storage.md#export-the-database).

## Verification matrix and last-audited date

Last audited: 2026-08-22

| Contract area | Automated evidence | Targeted verification |
| --- | --- | --- |
| Version, integration identity, and safe headers | Contract, client, model, and response-metadata tests | Confirm current discovery metadata parses without truncation |
| Model discovery and endpoint precedence | Model-route and endpoint-routing matrices | Compare route choices with live `supported_endpoints` |
| Responses fields, tools, media, and streaming | Request-contract, evaluated-candidate, payload-recovery, media, and stream-lifecycle tests | Exercise native and translated endpoint choices where advertised |
| Messages fields, headers, counting, and streaming | Messages-contract, header, handler, count-token, error, and lifecycle tests | Exercise native Messages and native token counting where advertised |
| Chat fields and bridges | Chat-contract, tolerant candidate routing, translation-fidelity, and fallback tests | Exercise native and best-effort fallback paths available to the account |
| WebSocket validation and continuation | Protocol, lifecycle, routing, security, and continuation tests | Complete a two-turn current-connection continuation |
| Account affinity and session token | Routing-affinity, account-router, control-plane, and token-scope tests | Confirm one affinity identity remains account-consistent |
| Attachment recovery authority | Destination, redirect, abort, timeout, byte/redirect-limit, logging, and per-adapter tests | Confirm inference clients have only the intended resource-bounded network authority |
| Errors, privacy, and observability | Exact-body client/log/Sentry, independent header redaction, local fallback, and administrator-debug tests | Confirm response-body equality without weakening request/header controls |
| Regression extensions | Search, compaction, retry, custom-provider reachability, control-plane, CORS, health, public-origin, transparent-proxy, Google/count, and client-compatibility tests | Probe only extensions enabled in the deployment |

Contract changes require focused red-green coverage, the full repository test
suite, lint, type checking, build, diff validation, and a tracked-diff scan for
committed credentials, private paths, and unapproved request/header leakage.
Live probes are capability-gated and must not be used to bypass upstream
authorization.

## Residual feature-flag, account, and provider limitations

Compatibility cannot enable a feature that the authenticated account,
integration identity, model, provider, organization policy, or upstream flag
does not expose. A safe upstream `400` or `404` for an unavailable policy,
model-session, intent, or Auto operation is a compatibility result, not a
reason to invent local success.

In particular, provider pinning, one-hour cache controls, modern computer or
image tools, Auto behavior, and multi-agent authorization remain conditional
on live metadata and upstream flags. Syntactic pass-through means only that the
gateway preserves a reviewed field; it is not a capability guarantee.

Models, endpoint combinations, limits, billing fields, quota fields, and
recommendation metadata can vary by account and over time. Clients must refresh
discovery and handle protocol-native availability errors. The local WebSocket
snapshot scope, no-storage affinity design, and model-scoped session-token rules
remain intentional limits rather than incomplete persistent-state support.
