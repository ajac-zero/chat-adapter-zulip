/**
 * Zulip adapter types.
 *
 * @see https://zulip.com/api/outgoing-webhooks
 * @see https://zulip.com/api/rest
 */

import type { Logger } from "chat";

/**
 * Zulip adapter configuration.
 *
 * The adapter reads outgoing-webhook payloads from Zulip and posts back
 * to the Zulip REST API using bot credentials.
 */
export interface ZulipAdapterConfig {
  /**
   * API key for the bot user. Defaults to `ZULIP_API_KEY`.
   *
   * Outgoing webhook bots have their key shown in the bot settings page.
   */
  apiKey?: string;
  /**
   * Bot user email (e.g. `bot@example.zulipchat.com`). Used as the
   * Basic Auth username when calling the Zulip REST API. Defaults to
   * `ZULIP_BOT_EMAIL`.
   */
  botEmail?: string;
  /** Logger instance for error reporting. Defaults to ConsoleLogger. */
  logger?: Logger;
  /**
   * Base URL of the Zulip organization, e.g. `https://example.zulipchat.com`.
   * Defaults to `ZULIP_SITE`. Trailing slashes are normalised away.
   */
  site?: string;
  /**
   * Override the bot username surfaced by the SDK. Defaults to
   * `ZULIP_BOT_USERNAME` and finally falls back to the local part of
   * `botEmail`.
   */
  userName?: string;
  /**
   * Shared secret embedded in the outgoing-webhook payload's `token`
   * field. Zulip generates this token when you create an outgoing
   * webhook bot — it is **distinct** from the bot's API key, even
   * though both look like 32-character tokens. Find it on the bot's
   * settings page under the outgoing-webhook configuration.
   *
   * When set, every incoming webhook is verified against it using a
   * timing-safe comparison. Defaults to `ZULIP_WEBHOOK_TOKEN`. When
   * unset, incoming requests are accepted with a one-time warning;
   * do not ship without it in production.
   *
   * @see https://zulip.com/api/outgoing-webhooks#example-payload
   */
  webhookToken?: string;
}

/**
 * Zulip recipient type for the current thread.
 *
 * - `stream`: a topic within a Zulip stream (a.k.a. channel)
 * - `private`: a direct message between users
 */
export type ZulipMessageType = "stream" | "private";

/**
 * Parsed thread identifier components.
 *
 * For stream messages: `{ type: "stream", streamId, topic }`.
 * For DMs: `{ type: "private", recipients }` where `recipients` is the
 * sorted list of user ids participating in the DM (excluding the bot
 * itself when known).
 */
export type ZulipThreadId =
  | {
      streamId: number;
      topic: string;
      type: "stream";
    }
  | {
      recipients: number[];
      type: "private";
    };

/**
 * Subset of a Zulip outgoing-webhook payload that the adapter relies on.
 *
 * @see https://zulip.com/api/outgoing-webhooks#example-payload
 */
export interface ZulipWebhookPayload {
  /** The unique key the bot interacts with via the REST API. */
  bot_email?: string;
  /** Bot full name. Useful as a userName fallback. */
  bot_full_name?: string;
  /** Numeric user id of the bot user receiving the message. */
  bot_user_id?: number;
  data?: string;
  message: ZulipMessage;
  /** Shared secret defined when configuring the outgoing webhook. */
  token: string;
  /** Type of trigger, e.g. "direct_message" or "mention". */
  trigger?: string;
}

/**
 * Zulip message object delivered via outgoing webhook and REST API.
 *
 * Only fields the adapter actually consumes are declared.
 */
export interface ZulipMessage {
  avatar_url?: string | null;
  /** Raw markdown content authored by the user. */
  content: string;
  /** Display recipient: stream name for streams, user list for DMs. */
  display_recipient: string | ZulipDMRecipient[];
  /** Server-side message identifier. */
  id: number;
  last_edit_timestamp?: number;
  /** Rendered HTML — not used (we re-parse markdown). */
  rendered_content?: string;
  sender_email: string;
  sender_full_name: string;
  sender_id: number;
  /** Stream id when `type === "stream"`. */
  stream_id?: number;
  subject: string;
  /** Unix timestamp in seconds. */
  timestamp: number;
  type: ZulipMessageType;
}

/**
 * Per-recipient entry inside the `display_recipient` array on a DM.
 */
export interface ZulipDMRecipient {
  email: string;
  full_name: string;
  id: number;
}

/**
 * Generic Zulip REST API response envelope.
 *
 * @see https://zulip.com/api/rest-error-handling
 */
export interface ZulipApiResponse {
  code?: string;
  /** Numeric id returned by `/messages` on success. */
  id?: number;
  msg?: string;
  result: "success" | "error";
  [key: string]: unknown;
}
