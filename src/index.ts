import { timingSafeEqual } from "node:crypto";
import {
  AdapterRateLimitError,
  AuthenticationError,
  cardToFallbackText,
  extractCard,
  NetworkError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import type {
  Adapter,
  AdapterPostableMessage,
  ChannelInfo,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  RawMessage,
  ThreadInfo,
  UserInfo,
  WebhookOptions,
} from "chat";
import { ConsoleLogger, convertEmojiPlaceholders, Message } from "chat";
import { truncateForZulip, ZulipFormatConverter } from "./markdown";
import type {
  ZulipAdapterConfig,
  ZulipApiResponse,
  ZulipDMRecipient,
  ZulipMessage,
  ZulipThreadId,
  ZulipWebhookPayload,
} from "./types";

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end--;
  }
  return url.slice(0, end);
};

const LOCAL_PART_PATTERN = /^([^@]+)@/;
const STREAM_THREAD_PATTERN = /^zulip:s:(\d+):(.*)$/;
const DM_THREAD_PATTERN = /^zulip:p:([\d,]+)$/;
const STREAM_CHANNEL_PATTERN = /^zulip:s:(\d+)$/;
const MENTION_ESCAPE_PATTERN = /[.*+?^${}()|[\]\\]/g;

/**
 * Body returned to Zulip from `handleWebhook`. Zulip's outgoing-webhook
 * spec parses the response as JSON and looks for an inline-reply field;
 * `response_not_required: true` tells Zulip "I handled this
 * asynchronously, don't post anything inline." Without this, Zulip
 * displays a noisy `Failure! Invalid JSON in response` warning in the
 * channel even when the webhook itself returned 200.
 *
 * @see https://zulip.com/api/outgoing-webhooks#sending-replies
 */
const ZULIP_ACK_BODY = '{"response_not_required":true}';
const ZULIP_ACK_HEADERS = { "content-type": "application/json" } as const;

interface ZulipMessageAuthor {
  fullName: string;
  isBot: boolean | "unknown";
  isMe: boolean;
  userId: string;
  userName: string;
}

interface ZulipMessagesQueryResponse extends ZulipApiResponse {
  found_anchor?: boolean;
  found_newest?: boolean;
  found_oldest?: boolean;
  messages?: ZulipMessage[];
}

interface ZulipMeResponse extends ZulipApiResponse {
  email?: string;
  full_name?: string;
  user_id?: number;
}

/**
 * Adapter for Zulip's outgoing-webhook + REST API model.
 *
 * Webhooks deliver every message addressed to the bot user; replies and
 * follow-up actions go through the Zulip REST API authenticated with
 * the bot's email + API key.
 */
export class ZulipAdapter implements Adapter<ZulipThreadId, ZulipMessage> {
  readonly name = "zulip";
  readonly lockScope = "channel" as const;

  protected readonly site: string;
  protected readonly apiKey: string;
  protected readonly logger: Logger;
  protected readonly formatConverter = new ZulipFormatConverter();

  protected chat: ChatInstance | null = null;
  protected webhookToken?: string;
  protected botEmail?: string;
  protected _botUserId?: string;
  protected _userName: string;
  protected readonly hasExplicitUserName: boolean;
  protected warnedNoVerification = false;

  get botUserId(): string | undefined {
    return this._botUserId;
  }

  get userName(): string {
    return this._userName;
  }

  constructor(config: ZulipAdapterConfig = {}) {
    const apiKey = config.apiKey ?? process.env.ZULIP_API_KEY;
    if (!apiKey) {
      throw new ValidationError(
        "zulip",
        "apiKey is required. Set ZULIP_API_KEY or provide it in config."
      );
    }

    const site = config.site ?? process.env.ZULIP_SITE;
    if (!site) {
      throw new ValidationError(
        "zulip",
        "site is required. Set ZULIP_SITE (e.g. https://example.zulipchat.com) or provide it in config."
      );
    }

    this.apiKey = apiKey;
    this.site = trimTrailingSlashes(site);
    this.botEmail = config.botEmail ?? process.env.ZULIP_BOT_EMAIL;
    this.webhookToken = config.webhookToken ?? process.env.ZULIP_WEBHOOK_TOKEN;
    this.logger = config.logger ?? new ConsoleLogger("info").child("zulip");

    const userName = config.userName ?? process.env.ZULIP_BOT_USERNAME;
    this.hasExplicitUserName = Boolean(userName);
    this._userName = userName ?? this.deriveUserNameFromEmail(this.botEmail);
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;

    if (!this.hasExplicitUserName) {
      const chatUserName = chat.getUserName?.();
      if (typeof chatUserName === "string" && chatUserName.trim()) {
        this._userName = chatUserName;
      }
    }

    if (!this.botEmail) {
      // Without an email we cannot authenticate against the REST API yet.
      // Defer identity resolution to the first webhook that surfaces it.
      this.logger.warn(
        "Zulip bot email not configured; identity will be filled in from the first incoming webhook"
      );
      return;
    }

    try {
      await this.refreshBotIdentity();
    } catch (error) {
      this.logger.warn("Failed to fetch Zulip bot identity", {
        error: String(error),
      });
    }
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    let payload: ZulipWebhookPayload;
    try {
      payload = (await request.json()) as ZulipWebhookPayload;
    } catch {
      return new Response('{"result":"error","msg":"Invalid JSON"}', {
        status: 400,
        headers: ZULIP_ACK_HEADERS,
      });
    }

    if (!this.verifyWebhookToken(payload.token)) {
      this.logger.warn("Zulip webhook rejected due to invalid token");
      return new Response('{"result":"error","msg":"Invalid token"}', {
        status: 401,
        headers: ZULIP_ACK_HEADERS,
      });
    }

    // Learn bot identity from the payload when not configured up-front.
    if (!this.botEmail && typeof payload.bot_email === "string") {
      this.botEmail = payload.bot_email;
    }
    if (!this._botUserId && typeof payload.bot_user_id === "number") {
      this._botUserId = String(payload.bot_user_id);
    }
    if (
      !this.hasExplicitUserName &&
      typeof payload.bot_full_name === "string"
    ) {
      this._userName = payload.bot_full_name;
    }

    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring Zulip webhook");
      return this.ackResponse();
    }

    if (!payload.message) {
      return this.ackResponse();
    }

    try {
      const threadId = this.threadIdFromMessage(payload.message);
      const parsed = this.toMessage(payload.message, threadId);
      this.chat.processMessage(this, threadId, parsed, options);
    } catch (error) {
      this.logger.warn("Failed to process Zulip webhook payload", {
        error: String(error),
      });
    }

    return this.ackResponse();
  }

  /**
   * Build the 200 ack response Zulip expects. The body is JSON so
   * Zulip's outgoing-webhook UI does not display a "Failure! Invalid
   * JSON in response" warning; `response_not_required: true` tells
   * Zulip to skip its inline-reply path since the adapter posts
   * replies via the REST API.
   */
  protected ackResponse(): Response {
    return new Response(ZULIP_ACK_BODY, {
      status: 200,
      headers: ZULIP_ACK_HEADERS,
    });
  }

  encodeThreadId(platformData: ZulipThreadId): string {
    if (platformData.type === "stream") {
      const encodedTopic = this.encodeTopic(platformData.topic);
      return `zulip:s:${platformData.streamId}:${encodedTopic}`;
    }

    const sorted = [...platformData.recipients].sort((a, b) => a - b);
    return `zulip:p:${sorted.join(",")}`;
  }

  decodeThreadId(threadId: string): ZulipThreadId {
    const streamMatch = threadId.match(STREAM_THREAD_PATTERN);
    if (streamMatch) {
      const [, streamRaw, topicRaw] = streamMatch;
      const streamId = Number.parseInt(streamRaw, 10);
      if (!Number.isFinite(streamId)) {
        throw new ValidationError(
          "zulip",
          `Invalid Zulip stream id in thread ID: ${threadId}`
        );
      }
      return {
        type: "stream",
        streamId,
        topic: this.decodeTopic(topicRaw),
      };
    }

    const dmMatch = threadId.match(DM_THREAD_PATTERN);
    if (dmMatch) {
      const recipients = dmMatch[1]
        .split(",")
        .map((value) => Number.parseInt(value, 10))
        .filter((value) => Number.isFinite(value));
      if (recipients.length === 0) {
        throw new ValidationError(
          "zulip",
          `Invalid Zulip DM thread ID: ${threadId}`
        );
      }
      return { type: "private", recipients };
    }

    throw new ValidationError("zulip", `Invalid Zulip thread ID: ${threadId}`);
  }

  channelIdFromThreadId(threadId: string): string {
    const decoded = this.decodeThreadId(threadId);
    if (decoded.type === "stream") {
      return `zulip:s:${decoded.streamId}`;
    }
    const sorted = [...decoded.recipients].sort((a, b) => a - b);
    return `zulip:p:${sorted.join(",")}`;
  }

  isDM(threadId: string): boolean {
    return this.decodeThreadId(threadId).type === "private";
  }

  async openDM(userId: string): Promise<string> {
    const numericId = Number.parseInt(userId, 10);
    if (!Number.isFinite(numericId)) {
      throw new ValidationError("zulip", `Invalid Zulip user id: ${userId}`);
    }
    return this.encodeThreadId({ type: "private", recipients: [numericId] });
  }

  parseMessage(raw: ZulipMessage): Message<ZulipMessage> {
    return this.toMessage(raw, this.threadIdFromMessage(raw));
  }

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<ZulipMessage>> {
    const decoded = this.decodeThreadId(threadId);
    const content = this.renderOutboundContent(message);

    if (!content.trim()) {
      throw new ValidationError("zulip", "Message content cannot be empty");
    }

    const payload =
      decoded.type === "stream"
        ? {
            type: "stream",
            to: String(decoded.streamId),
            topic: decoded.topic,
            content,
          }
        : {
            type: "direct",
            to: JSON.stringify(decoded.recipients),
            content,
          };

    const response = await this.zulipFetch<ZulipApiResponse>(
      "POST",
      "/api/v1/messages",
      payload
    );

    const messageId = response.id;
    if (typeof messageId !== "number") {
      throw new NetworkError(
        "zulip",
        "Zulip POST /api/v1/messages did not return a message id"
      );
    }

    const raw = await this.fetchSingleZulipMessage(messageId);
    return {
      id: String(raw.id),
      threadId: this.threadIdFromMessage(raw),
      raw,
    };
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<ZulipMessage>> {
    const numericId = this.toNumericMessageId(messageId);
    const content = this.renderOutboundContent(message);

    if (!content.trim()) {
      throw new ValidationError("zulip", "Message content cannot be empty");
    }

    await this.zulipFetch<ZulipApiResponse>(
      "PATCH",
      `/api/v1/messages/${numericId}`,
      { content }
    );

    const raw = await this.fetchSingleZulipMessage(numericId);
    return {
      id: String(raw.id),
      threadId: threadId || this.threadIdFromMessage(raw),
      raw,
    };
  }

  async deleteMessage(_threadId: string, messageId: string): Promise<void> {
    const numericId = this.toNumericMessageId(messageId);
    await this.zulipFetch<ZulipApiResponse>(
      "DELETE",
      `/api/v1/messages/${numericId}`
    );
  }

  async addReaction(
    _threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const numericId = this.toNumericMessageId(messageId);
    await this.zulipFetch<ZulipApiResponse>(
      "POST",
      `/api/v1/messages/${numericId}/reactions`,
      { emoji_name: this.toEmojiName(emoji) }
    );
  }

  async removeReaction(
    _threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const numericId = this.toNumericMessageId(messageId);
    await this.zulipFetch<ZulipApiResponse>(
      "DELETE",
      `/api/v1/messages/${numericId}/reactions`,
      { emoji_name: this.toEmojiName(emoji) }
    );
  }

  async startTyping(threadId: string): Promise<void> {
    const decoded = this.decodeThreadId(threadId);
    const payload: Record<string, string> =
      decoded.type === "stream"
        ? {
            type: "stream",
            stream_id: String(decoded.streamId),
            topic: decoded.topic,
            op: "start",
          }
        : {
            type: "direct",
            to: JSON.stringify(decoded.recipients),
            op: "start",
          };
    await this.zulipFetch<ZulipApiResponse>("POST", "/api/v1/typing", payload);
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<ZulipMessage>> {
    const decoded = this.decodeThreadId(threadId);
    const narrow =
      decoded.type === "stream"
        ? [
            { operator: "channel", operand: decoded.streamId },
            { operator: "topic", operand: decoded.topic },
          ]
        : [{ operator: "dm", operand: decoded.recipients }];

    return this.fetchByNarrow(narrow, options, threadId);
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const decoded = this.decodeThreadId(threadId);
    if (decoded.type === "stream") {
      return {
        id: threadId,
        channelId: `zulip:s:${decoded.streamId}`,
        channelName: decoded.topic,
        isDM: false,
        metadata: {
          streamId: decoded.streamId,
          topic: decoded.topic,
        },
      };
    }
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      isDM: true,
      metadata: {
        recipients: decoded.recipients,
      },
    };
  }

  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const streamMatch = channelId.match(STREAM_CHANNEL_PATTERN);
    if (!streamMatch) {
      throw new ValidationError(
        "zulip",
        `fetchChannelInfo only supports stream channels, got: ${channelId}`
      );
    }
    const streamId = Number.parseInt(streamMatch[1], 10);
    const response = await this.zulipFetch<
      ZulipApiResponse & { stream?: { name?: string; description?: string } }
    >("GET", `/api/v1/streams/${streamId}`);
    return {
      id: channelId,
      name: response.stream?.name,
      isDM: false,
      metadata: {
        streamId,
        stream: response.stream,
      },
    };
  }

  async getUser(userId: string): Promise<UserInfo | null> {
    const numericId = Number.parseInt(userId, 10);
    if (!Number.isFinite(numericId)) {
      return null;
    }
    try {
      const response = await this.zulipFetch<
        ZulipApiResponse & {
          user?: {
            user_id: number;
            email: string;
            full_name: string;
            is_bot?: boolean;
            avatar_url?: string | null;
          };
        }
      >("GET", `/api/v1/users/${numericId}`);
      const user = response.user;
      if (!user) {
        return null;
      }
      return {
        userId: String(user.user_id),
        userName: user.email,
        fullName: user.full_name,
        email: user.email,
        isBot: user.is_bot ?? false,
        avatarUrl: user.avatar_url ?? undefined,
      };
    } catch {
      return null;
    }
  }

  // --- internals ---------------------------------------------------------

  /**
   * Render an outbound `AdapterPostableMessage` to a Zulip-ready body.
   *
   * Cards are flattened to markdown fallback text via the shared
   * `cardToFallbackText` helper (Zulip has no card primitive).
   * Everything else goes through the format converter. The result is
   * then run through `convertEmojiPlaceholders` so the SDK's
   * `{{emoji:name}}` placeholders surface as Unicode emoji rather
   * than leaking as literal text, and finally truncated to fit
   * Zulip's 10 000-character per-message limit.
   */
  protected renderOutboundContent(message: AdapterPostableMessage): string {
    const card = extractCard(message);
    const rendered = card
      ? this.formatConverter.fromMarkdown(
          cardToFallbackText(card, { boldFormat: "**" })
        )
      : this.formatConverter.renderPostable(message);

    return truncateForZulip(convertEmojiPlaceholders(rendered, "gchat"));
  }

  protected verifyWebhookToken(token: string | undefined): boolean {
    if (!this.webhookToken) {
      if (!this.warnedNoVerification) {
        this.warnedNoVerification = true;
        this.logger.warn(
          "Zulip webhook verification is disabled. Set ZULIP_WEBHOOK_TOKEN or webhookToken to verify incoming requests."
        );
      }
      return true;
    }
    if (typeof token !== "string" || token.length === 0) {
      return false;
    }
    try {
      const a = Buffer.from(token);
      const b = Buffer.from(this.webhookToken);
      return a.length === b.length && timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  protected threadIdFromMessage(raw: ZulipMessage): string {
    if (raw.type === "stream") {
      const streamId = raw.stream_id;
      if (typeof streamId !== "number") {
        throw new ValidationError(
          "zulip",
          "Stream message is missing stream_id"
        );
      }
      return this.encodeThreadId({
        type: "stream",
        streamId,
        topic: raw.subject ?? "",
      });
    }

    const recipients = this.dmParticipantIds(raw);
    return this.encodeThreadId({ type: "private", recipients });
  }

  protected dmParticipantIds(raw: ZulipMessage): number[] {
    const display = raw.display_recipient;
    if (!Array.isArray(display)) {
      return [raw.sender_id];
    }
    const botUserId = this._botUserId
      ? Number.parseInt(this._botUserId, 10)
      : undefined;
    const ids = display
      .map((entry: ZulipDMRecipient) => entry.id)
      .filter((id) => (botUserId ? id !== botUserId : true));
    return ids.length > 0 ? ids : display.map((entry) => entry.id);
  }

  protected toMessage(
    raw: ZulipMessage,
    threadId: string
  ): Message<ZulipMessage> {
    const author = this.toAuthor(raw);
    const text = raw.content ?? "";
    const dateSent = new Date(raw.timestamp * 1000);
    const edited = typeof raw.last_edit_timestamp === "number";

    return new Message<ZulipMessage>({
      id: String(raw.id),
      threadId,
      text,
      formatted: this.formatConverter.toAst(text),
      raw,
      author,
      metadata: {
        dateSent,
        edited,
        editedAt: edited
          ? new Date((raw.last_edit_timestamp ?? 0) * 1000)
          : undefined,
      },
      attachments: [],
      isMention: this.isBotMentioned(text),
    });
  }

  protected toAuthor(raw: ZulipMessage): ZulipMessageAuthor {
    return {
      userId: String(raw.sender_id),
      userName: raw.sender_email,
      fullName: raw.sender_full_name,
      isBot: "unknown",
      isMe: this._botUserId ? String(raw.sender_id) === this._botUserId : false,
    };
  }

  protected isBotMentioned(text: string): boolean {
    if (!text) {
      return false;
    }
    const userName = this._userName;
    if (!userName) {
      return false;
    }
    // Zulip mentions look like @**Full Name** or @_**Full Name**_
    const escaped = userName.replace(MENTION_ESCAPE_PATTERN, "\\$&");
    const mentionPattern = new RegExp(`@_?\\*\\*${escaped}\\*\\*_?`, "i");
    return mentionPattern.test(text);
  }

  protected async refreshBotIdentity(): Promise<void> {
    const me = await this.zulipFetch<ZulipMeResponse>(
      "GET",
      "/api/v1/users/me"
    );
    if (typeof me.user_id === "number") {
      this._botUserId = String(me.user_id);
    }
    if (!this.hasExplicitUserName && typeof me.full_name === "string") {
      this._userName = me.full_name;
    }
    if (!this.botEmail && typeof me.email === "string") {
      this.botEmail = me.email;
    }
    this.logger.info("Zulip adapter initialized", {
      botUserId: this._botUserId,
      userName: this._userName,
    });
  }

  protected async fetchSingleZulipMessage(id: number): Promise<ZulipMessage> {
    const response = await this.zulipFetch<
      ZulipApiResponse & { message?: ZulipMessage }
    >("GET", `/api/v1/messages/${id}?apply_markdown=false`);
    if (!response.message) {
      throw new ResourceNotFoundError("zulip", "message", String(id));
    }
    return response.message;
  }

  protected async fetchByNarrow(
    narrow: Array<{ operator: string; operand: unknown }>,
    options: FetchOptions,
    threadId: string
  ): Promise<FetchResult<ZulipMessage>> {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
    const direction = options.direction ?? "backward";
    const anchor =
      options.cursor ?? (direction === "forward" ? "oldest" : "newest");

    const params = new URLSearchParams({
      anchor,
      narrow: JSON.stringify(narrow),
      apply_markdown: "false",
      num_before: direction === "backward" ? String(limit) : "0",
      num_after: direction === "forward" ? String(limit) : "0",
    });

    const response = await this.zulipFetch<ZulipMessagesQueryResponse>(
      "GET",
      `/api/v1/messages?${params.toString()}`
    );

    const rawMessages = response.messages ?? [];
    const messages = rawMessages.map((raw) => this.toMessage(raw, threadId));

    let nextCursor: string | undefined;
    if (direction === "backward") {
      if (!response.found_oldest && messages.length > 0) {
        nextCursor = String(rawMessages[0].id);
      }
    } else if (!response.found_newest && messages.length > 0) {
      nextCursor = String(rawMessages.at(-1)?.id);
    }

    return { messages, nextCursor };
  }

  protected toNumericMessageId(messageId: string): number {
    const numeric = Number.parseInt(messageId, 10);
    if (!Number.isFinite(numeric)) {
      throw new ValidationError(
        "zulip",
        `Invalid Zulip message id: ${messageId}`
      );
    }
    return numeric;
  }

  protected toEmojiName(emoji: EmojiValue | string): string {
    if (typeof emoji === "string") {
      const stripped = emoji.replace(/^:|:$/g, "").trim();
      if (!stripped) {
        throw new ValidationError("zulip", "Emoji name cannot be empty");
      }
      return stripped;
    }
    return emoji.name;
  }

  protected encodeTopic(topic: string): string {
    return Buffer.from(topic, "utf8").toString("base64url");
  }

  protected decodeTopic(encoded: string): string {
    return Buffer.from(encoded, "base64url").toString("utf8");
  }

  protected deriveUserNameFromEmail(email: string | undefined): string {
    if (!email) {
      return "bot";
    }
    const match = email.match(LOCAL_PART_PATTERN);
    return match ? match[1] : "bot";
  }

  protected authHeader(): string {
    if (!this.botEmail) {
      throw new AuthenticationError(
        "zulip",
        "Zulip bot email is not configured; cannot authenticate API request"
      );
    }
    const credentials = Buffer.from(
      `${this.botEmail}:${this.apiKey}`,
      "utf8"
    ).toString("base64");
    return `Basic ${credentials}`;
  }

  protected async zulipFetch<TResult>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>
  ): Promise<TResult> {
    const url = `${this.site}${path}`;
    const headers: Record<string, string> = {
      Authorization: this.authHeader(),
      Accept: "application/json",
    };

    let requestBody: string | undefined;
    if (body && (method === "POST" || method === "PATCH")) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(body)) {
        if (value === undefined || value === null) {
          continue;
        }
        params.set(key, String(value));
      }
      requestBody = params.toString();
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: requestBody,
      });
    } catch (error) {
      throw new NetworkError(
        "zulip",
        `Network error calling Zulip ${method} ${path}`,
        error instanceof Error ? error : undefined
      );
    }

    let data: ZulipApiResponse;
    try {
      data = (await response.json()) as ZulipApiResponse;
    } catch {
      throw new NetworkError(
        "zulip",
        `Failed to parse Zulip response for ${method} ${path}`
      );
    }

    if (!response.ok || data.result === "error") {
      this.throwZulipApiError(method, path, response.status, data);
    }

    return data as unknown as TResult;
  }

  protected throwZulipApiError(
    method: string,
    path: string,
    status: number,
    data: ZulipApiResponse
  ): never {
    const description = data.msg ?? `Zulip ${method} ${path} failed`;

    if (status === 429) {
      throw new AdapterRateLimitError("zulip");
    }
    if (status === 401) {
      throw new AuthenticationError("zulip", description);
    }
    if (status === 403) {
      throw new PermissionError("zulip", `${method} ${path}`);
    }
    if (status === 404) {
      throw new ResourceNotFoundError("zulip", `${method} ${path}`);
    }
    if (status >= 400 && status < 500) {
      throw new ValidationError("zulip", description);
    }

    throw new NetworkError(
      "zulip",
      `${description} (status ${status}, code ${data.code ?? "unknown"})`
    );
  }
}

export function createZulipAdapter(config?: ZulipAdapterConfig): ZulipAdapter {
  return new ZulipAdapter(config ?? {});
}

export {
  truncateForZulip,
  ZULIP_MESSAGE_LIMIT,
  ZulipFormatConverter,
} from "./markdown";
export type {
  ZulipAdapterConfig,
  ZulipApiResponse,
  ZulipDMRecipient,
  ZulipMessage,
  ZulipMessageType,
  ZulipThreadId,
  ZulipWebhookPayload,
} from "./types";
