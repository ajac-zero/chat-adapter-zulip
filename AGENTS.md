# AGENTS.md — `chat-adapter-zulip`

Guidance for coding agents working in this package.

## Overview

`chat-adapter-zulip` connects a [Chat SDK](https://chat-sdk.dev) bot
to a [Zulip](https://zulip.com) organization. The adapter consumes
Zulip's **Outgoing webhook** integration for inbound traffic and
posts back through the Zulip REST API authenticated as the bot user.

Scope is intentionally limited to what outgoing webhooks deliver: new
stream messages where the bot is `@`-mentioned, and direct messages
addressed to the bot. Reaction events, message edits, and presence
updates are **not** received on this channel — layer a Zulip
event-queue poller on top if you need them.

## Directory layout

```
.
├── src/
│   ├── index.ts             # ZulipAdapter + createZulipAdapter
│   ├── index.test.ts
│   ├── markdown.ts          # ZulipFormatConverter + truncateForZulip
│   ├── markdown.test.ts
│   └── types.ts             # ZulipAdapterConfig + webhook + REST typings
├── sample-messages.md       # captured outgoing-webhook payloads
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── vitest.config.ts
└── README.md
```

## Build, test, typecheck

```bash
pnpm install
pnpm build
pnpm dev
pnpm test
pnpm test:watch
pnpm typecheck
pnpm clean
```

## Public surface

Main exports from `src/index.ts`:

- `createZulipAdapter(config?)` — primary factory. Auto-detects
  `ZULIP_SITE`, `ZULIP_BOT_EMAIL`, `ZULIP_API_KEY`,
  `ZULIP_BOT_USERNAME`, and `ZULIP_WEBHOOK_TOKEN`.
- `ZulipAdapter` class — implements `Adapter<ZulipThreadId, ZulipMessage>`.
  Public methods: `handleWebhook`, `postMessage`, `editMessage`,
  `deleteMessage`, `addReaction`, `removeReaction`, `startTyping`,
  `fetchMessages`, `fetchThread`, `fetchChannelInfo`, `getUser`,
  `openDM`, `isDM`.
- Configuration: `ZulipAdapterConfig`, `ZulipThreadId`,
  `ZulipMessage`, `ZulipWebhookPayload`, `ZulipApiResponse`.
- Helpers: `ZulipFormatConverter`, `truncateForZulip`,
  `ZULIP_MESSAGE_LIMIT`.

## Thread ID format

Zulip routes messages by `(stream_id, topic)` for streams and by the
participating user IDs for direct messages. Both are encoded into the
SDK's flat `string` thread-ID convention:

```
zulip:s:{streamId}:{base64UrlTopic}     # stream + topic
zulip:p:{sortedUserIds}                  # direct message (csv)
```

Topics are base64url-encoded because they may contain arbitrary
characters including the `:` delimiter the SDK uses for thread IDs.

`isDM(threadId)` returns `true` when the prefix is `zulip:p:`.

## Webhook flow

`ZulipAdapter.handleWebhook(request, options)` is the entry point.

1. **Token verification** — Zulip outgoing-webhook bots are issued a
   dedicated **webhook token** at creation time, distinct from the
   bot's API key (both are 32-character strings, so they look
   identical and are easy to confuse — the webhook token is shown on
   the bot's settings page under the outgoing-webhook configuration).
   When `webhookToken` (or `ZULIP_WEBHOOK_TOKEN`) is configured, the
   adapter compares the payload's `token` field against it with
   `timingSafeEqual`. When unset, a warning is logged once and
   requests are accepted; do not ship without it in production.
2. **Identity bootstrap** — the first webhook fills in `botEmail`,
   `botUserId`, and (when not pinned via config) `userName` from the
   payload's `bot_email`, `bot_user_id`, and `bot_full_name` fields.
   This is the recommended way to discover the bot's identity in
   serverless environments where `initialize()` cannot reliably reach
   `/api/v1/users/me`.
3. **Routing** — `payload.message` is converted to an SDK `Message`
   and handed to `chat.processMessage(this, threadId, message, options)`.
4. **Response** — always returns `200 OK` with a JSON body
   (`{"response_not_required":true}`) so Zulip's outgoing-webhook UI
   does not display a "Failure! Invalid JSON in response" warning.
   Outbound REST API calls made by handlers go through
   `options.waitUntil` so the webhook response stays fast.

There is no inbound event for reactions or edits on this channel.

## REST API

Authenticated with HTTP Basic over `{botEmail}:{apiKey}` (Zulip's
documented scheme). Bodies are `application/x-www-form-urlencoded`.

| SDK method | Zulip endpoint |
|---|---|
| `postMessage` (stream) | `POST /api/v1/messages` with `type=stream`, `to={streamId}`, `topic=…` |
| `postMessage` (DM) | `POST /api/v1/messages` with `type=direct`, `to=JSON.stringify([userId, …])` |
| `editMessage` | `PATCH /api/v1/messages/{id}` |
| `deleteMessage` | `DELETE /api/v1/messages/{id}` |
| `addReaction` | `POST /api/v1/messages/{id}/reactions` |
| `removeReaction` | `DELETE /api/v1/messages/{id}/reactions` |
| `startTyping` | `POST /api/v1/typing` |
| `fetchMessages` | `GET /api/v1/messages` with `narrow=[…]` + `anchor` + `num_before`/`num_after` |
| `getUser` | `GET /api/v1/users/{id}` |
| `fetchChannelInfo` | `GET /api/v1/streams/{streamId}` |

Error status mapping (in `throwZulipApiError`):

- `429` → `AdapterRateLimitError`
- `401` → `AuthenticationError`
- `403` → `PermissionError`
- `404` → `ResourceNotFoundError`
- other `4xx` → `ValidationError`
- `5xx` / network failure → `NetworkError`

## Format conversion

Zulip's markdown dialect is close to CommonMark + GFM. The default
`BaseFormatConverter` round-trip (via `parseMarkdown` /
`stringifyMarkdown`) is good enough for v1: bold, italics, lists,
links, fenced code, and GFM tables all survive untouched.

Zulip-specific syntax (`@**Name**`, `@_**Name**_`, `#**stream**`,
`#**stream>topic**`, `@*group*`, `:emoji:`) is **not** mapped to
mdast node types — it survives as plain text in `Text` nodes. Callers
that need to emit these constructs verbatim should use
`{ raw: "…" }` in their `PostableMessage` to bypass the renderer.

SDK emoji placeholders (`{{emoji:name}}`) are substituted with
Unicode emoji before sending, via `convertEmojiPlaceholders(..., "gchat")`.

Outbound bodies are truncated to Zulip's 10 000-character server-side
limit by `truncateForZulip`, with an ellipsis appended.

## Quirks worth remembering

- **Two 32-char tokens, easy to mix up.** Outgoing-webhook bots have
  **both** a REST API key (`ZULIP_API_KEY`, used for Basic Auth on
  outbound calls) **and** a separate webhook token
  (`ZULIP_WEBHOOK_TOKEN`, the `token` field on every inbound payload).
  Both are 32-character strings and look indistinguishable — if
  webhook verification 401s, double-check you copied the right one
  from the bot's settings page.
- **No reaction events.** `addReaction` / `removeReaction` only **send**
  reactions; the adapter never receives them on the webhook channel.
- **No edit/delete events.** Same story — edits and deletions can be
  sent but never observed.
- **Bot DM-addressing.** Bots are addressable in DMs without being
  subscribed to any stream. Don't gate DM handling on subscription.
- **`display_recipient` shape varies.** For stream messages it's a
  string (the stream name); for DMs it's an array of user objects.
  `dmParticipantIds` strips the bot from the array when the bot id is
  known so the resulting thread ID is stable across both directions of
  the DM.
- **Topic delimiter collisions.** Topic strings may contain `:`, `/`,
  and other characters that conflict with the SDK's thread-ID
  delimiter — always go through `encodeThreadId` / `decodeThreadId`.
- **Identity at startup.** When deployed serverlessly, `initialize()`
  can't reliably hit `/api/v1/users/me`. The first webhook fills in
  the missing fields from `payload.bot_email` / `bot_user_id` /
  `bot_full_name`.
- **`fetchMessages` direction semantics.** Zulip's API uses
  `anchor` + `num_before`/`num_after`; the adapter sets exactly one of
  the two counts based on `FetchOptions.direction`.
- **DM endpoint name.** Zulip's REST API accepts `type=direct` for
  outbound; older deployments accepted `type=private`. The adapter
  emits `direct` exclusively — bump the minimum Zulip server version
  if you encounter legacy installs that reject it.

## Testing approach

- **Unit tests** are colocated with each module (`*.test.ts`). The
  adapter mocks `globalThis.fetch` directly; never hit a real Zulip
  server from unit tests.
- **New webhook shapes** should be captured in
  [`sample-messages.md`](sample-messages.md) before being wired into
  parsers.

## Coding conventions

- Use named exports throughout. No default exports.
- Zulip API typings live in `types.ts` — extend them in place rather
  than pulling a third-party dependency.
- Errors map to `@chat-adapter/shared`
  (`AuthenticationError`, `AdapterRateLimitError`, `NetworkError`,
  `ValidationError`, `PermissionError`, `ResourceNotFoundError`).
- Top-level regex literals only.
- Always escape user-provided text before string concatenation; use
  the format converter for any user-authored content destined for the
  Zulip API.

## Releases

- Versioning follows semver, independent of the Chat SDK's
  fixed-version release train.
- Tag releases with `git tag v$(node -p "require('./package.json').version") && git push --tags`
  before `npm publish`.

## Relationship to the official adapter

This package is a **community fork** of work pending upstream review
at the Chat SDK repository. Once `@chat-adapter/zulip` ships in the
official `@chat-adapter/*` scope, this package will be deprecated
with `npm deprecate` in favour of the official one.

Until then, this is the canonical home — file issues here, not
upstream.
