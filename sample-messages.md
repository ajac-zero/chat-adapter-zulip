# Zulip sample webhook payloads

Reference payloads delivered to the bot's webhook endpoint via Zulip's
**Outgoing webhook** integration. Use these when extending parser logic
or writing fixtures.

The canonical reference is the Zulip API docs:
<https://zulip.com/api/outgoing-webhooks#example-payload>.

## Stream mention

A user `@`-mentions the bot in a stream the bot is subscribed to.

```json
{
  "token": "<webhook token>",
  "bot_email": "bot@example.zulipchat.com",
  "bot_user_id": 12,
  "bot_full_name": "Chat SDK Bot",
  "trigger": "mention",
  "message": {
    "id": 1001,
    "type": "stream",
    "stream_id": 7,
    "subject": "release planning",
    "display_recipient": "general",
    "sender_id": 99,
    "sender_email": "alice@example.zulipchat.com",
    "sender_full_name": "Alice",
    "content": "hey @**Chat SDK Bot** can you help?",
    "timestamp": 1700000000
  }
}
```

Key fields:

- `trigger` — `"mention"` for stream `@`-mentions.
- `message.type` — `"stream"`.
- `message.stream_id` + `message.subject` — together identify the thread.
- `message.content` — raw markdown with Zulip mention syntax preserved
  (`@**Full Name**`).

## Direct message

A user DMs the bot. Bots can be DM-addressed even without being
subscribed to any stream.

```json
{
  "token": "<webhook token>",
  "bot_email": "bot@example.zulipchat.com",
  "bot_user_id": 12,
  "bot_full_name": "Chat SDK Bot",
  "trigger": "direct_message",
  "message": {
    "id": 1003,
    "type": "private",
    "subject": "",
    "display_recipient": [
      { "id": 99, "email": "alice@example.zulipchat.com", "full_name": "Alice" },
      { "id": 12, "email": "bot@example.zulipchat.com", "full_name": "Chat SDK Bot" }
    ],
    "sender_id": 99,
    "sender_email": "alice@example.zulipchat.com",
    "sender_full_name": "Alice",
    "content": "ping from DM",
    "timestamp": 1700000120
  }
}
```

Key fields:

- `trigger` — `"direct_message"`.
- `message.type` — `"private"`.
- `message.display_recipient` — array of user objects participating in
  the DM, including the bot itself.
- `message.subject` — empty for DMs.

## Stream message with rich formatting

Zulip's markdown dialect is close to GFM with platform extensions for
mentions (`@**Name**`), silent mentions (`@_**Name**_`), stream links
(`#**stream**` or `#**stream>topic**`), user-group mentions
(`@*group name*`), and emoji shortcodes (`:tada:`).

```json
{
  "token": "<webhook token>",
  "trigger": "mention",
  "message": {
    "id": 1010,
    "type": "stream",
    "stream_id": 7,
    "subject": "demo",
    "display_recipient": "general",
    "sender_id": 99,
    "sender_email": "alice@example.zulipchat.com",
    "sender_full_name": "Alice",
    "content": "@**Chat SDK Bot** see #**general>release planning** :tada:\n\n```ts\nconst x = 1;\n```",
    "timestamp": 1700000200
  }
}
```

## Group direct message

Same shape as a 1:1 DM but with more than two entries in
`display_recipient`.

```json
{
  "token": "<webhook token>",
  "trigger": "direct_message",
  "message": {
    "id": 1020,
    "type": "private",
    "subject": "",
    "display_recipient": [
      { "id": 99, "email": "alice@example.zulipchat.com", "full_name": "Alice" },
      { "id": 42, "email": "bob@example.zulipchat.com",   "full_name": "Bob" },
      { "id": 12, "email": "bot@example.zulipchat.com",   "full_name": "Chat SDK Bot" }
    ],
    "sender_id": 99,
    "sender_email": "alice@example.zulipchat.com",
    "sender_full_name": "Alice",
    "content": "everyone here?",
    "timestamp": 1700000300
  }
}
```

## What outgoing webhooks do **not** deliver

The following events are silent on the outgoing-webhook channel and
require a Zulip event-queue poller layered on top of this adapter to
observe:

- Reactions added or removed on existing messages.
- Edits or deletions of existing messages.
- Stream subscription changes, user presence updates, typing events.
- Messages in streams the bot is not subscribed to (and not
  `@`-mentioned in).
