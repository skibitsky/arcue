import { realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ghostFramesText, warningPrompt } from "@arcue/core";
import { connectToCore, fromNativePath, readBridgeInfo, systemClock } from "@arcue/platform-node";
import type {
  AssetInspection,
  AssetSummary,
  CommandInput,
  CommandOutput,
  Comment,
  CoreClient,
  CoreKind,
  ReviewFile,
  ShownModel,
  TimeSelection,
  WindowChannelOutput,
} from "@arcue/protocol";
import {
  ArcueError,
  COMMENT_ID_PATTERN,
  chatMessageIdSchema,
  MCP_VIEW_META_KEY,
  MCP_VIEW_URI,
  MODEL_FILE_EXTENSIONS,
  viewAddress,
  WINDOW_CHANNEL_META_KEY,
  WINDOW_CHANNEL_TOOL,
  windowChannelInputSchema,
} from "@arcue/protocol";
import {
  getUiCapability,
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, ImageContent, TextContent } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import type { CardComment, CardData, CommentsCardData, InspectionCardData, RoundMeta } from "./card-data";
import { CARD_META_KEY, CARD_URI, MAX_SCREENSHOTS, ROUND_META_KEY } from "./card-data";
import {
  compareFailure,
  compareInView,
  compareTurn,
  describeChange,
  describeDiff,
  noEarlierVersion,
  versionBefore,
} from "./compare";
import { formatInspection, formatLabel, inspectFile } from "./inspect";
import { connectForOpen } from "./routing";
import type { RelaySocket } from "./window-relay";
import { openWindowSocket, WindowRelay } from "./window-relay";

export interface ArcueMcpOptions {
  userData: string;
  view: string;
  /** Keeps every tool to this core, which the server never starts, as for the agent chat inside Arcue. */
  core?: CoreKind;
  /** The Arcue chat this server was started for, independent of the provider's thread id. */
  chatId?: string;
  /** Where relative paths start, for a server kept to no core; one kept to a core takes only absolute paths. */
  cwd: string;
  importWorkerEntry: string;
  /** Starts Arcue in the browser in the background, as `arcue serve --detach` does, or rejects saying why it did not. */
  startServe: () => Promise<void>;
  version: string;
  /** The page of Arcue's card, which apps that show MCP Apps render for `get_comments` and `inspect_model`. */
  cardHtml: () => Promise<string>;
  /** The page of Arcue's view, which apps that show MCP Apps render for `open_model`. */
  viewHtml: () => Promise<string>;
  /** Connects a window of the view an app shows to Arcue in the browser. Defaults to a socket with the token. */
  openWindow?: (url: string, token: string, view: string) => Promise<RelaySocket>;
  /** How long a tool waits for a model to load. Defaults to 2 minutes. */
  loadTimeoutMs?: number;
  /**
   * How long the server waits for each view to call again before it takes the view for gone and closes its window, when
   * `open_model` shows a model or a view connects to take one. Defaults to 3 seconds.
   */
  sweepMs?: number;
}

/** The card's page, which the build writes beside `arcue.js`. */
export const bundledCardPage = fileURLToPath(new URL("./card.html", import.meta.url));

/** The view's page, which the build of the web UI writes beside `arcue.js`. */
export const bundledViewPage = fileURLToPath(new URL("./view.html", import.meta.url));

/** The view of a server that has no `--view` and no session's variables. */
const DEFAULT_VIEW = "mcp";
/** The most PNG bytes one result carries, so that it stays within what MCP clients read. */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const LOAD_POLL_MS = 200;
/** How long views wait after Arcue in the browser failed to start before one starts it again. */
const START_RETRY_MS = 10_000;
/** The most models whose last showing a view's channel records. */
const MAX_SHOWN = 1000;
const VIEW_READY_MS = 30_000;

const OLDER_CORE =
  "The Arcue that runs is older than this arcue command and cannot show models in a session's view. Restart it.";

/**
 * A model file's path. A server kept to one core serves an agent chat in Arcue, whose folder changes from one message
 * to the next, so it takes only absolute paths.
 */
function pathInputFor(kept: boolean) {
  return z
    .string()
    .min(1)
    .describe(
      kept
        ? "The model file's absolute path, such as an FBX or .blend, as Arcue's notes and list_models give it."
        : "The model file, such as an FBX or .blend: absolute, or relative to the folder the server runs in.",
    );
}
const clipInput = z
  .string()
  .min(1)
  .describe('A clip by its name in the file, as round.json and inspect_model give it, such as "Armature|Walk".');
const frameInput = z.int().min(0).max(0xffffffff).describe("A frame of the clip, counted from 0.");
const commentInput = z
  .string()
  .regex(new RegExp(`^${COMMENT_ID_PATTERN}$`), "Expected a comment id.")
  .describe('A comment id, such as "c01k9qv3m4x7r2t8w5y6z0abcde", from get_comments or round.json.');

const text = (value: string): TextContent => ({ type: "text", text: value });
const image = (png: Uint8Array): ImageContent => ({
  type: "image",
  data: Buffer.from(png).toString("base64"),
  mimeType: "image/png",
});
const result = (...content: (TextContent | ImageContent)[]): CallToolResult => ({ content });
const carded = (card: CardData, ...content: (TextContent | ImageContent)[]): CallToolResult => ({
  content,
  _meta: { [CARD_META_KEY]: card },
});
/** The longest lists of meshes and clips a card shows. */
const CARD_LIST_LIMIT = 200;

interface Core {
  client: CoreClient;
  kind: CoreKind;
  /** The address of the view's page, when Arcue runs in the browser. */
  page: string | null;
  /** The server started Arcue in the browser for this call. */
  started: boolean;
}

const viewResult = (shown: ShownModel, ...content: TextContent[]): CallToolResult => ({
  content,
  structuredContent: { [MCP_VIEW_META_KEY]: shown },
  _meta: { [MCP_VIEW_META_KEY]: shown },
});
const channelResult = (output: WindowChannelOutput): CallToolResult => ({
  content: [],
  _meta: { [WINDOW_CHANNEL_META_KEY]: output },
});

/** The MCP server of `arcue mcp`. Each tool call connects to the core that `arcue open` would use for the view. */
export function createArcueMcpServer(given: ArcueMcpOptions): McpServer {
  let starting: Promise<void> | null = null;
  const options: ArcueMcpOptions = {
    ...given,
    startServe: () =>
      (starting ??= given.startServe().finally(() => {
        starting = null;
      })),
  };
  const leases: Leases = new Map();
  /** When `open_model` last showed each model, by its path, so a view of an earlier one can tell. */
  const shownAt = new Map<string, number>();
  const opened = new Set<number>();
  let lastShown = 0;
  const openWindow = options.openWindow ?? openWindowSocket;
  /** Why Arcue in the browser last failed to start for a view, so views that call again soon do not start it again. */
  let startFailure: { at: number; error: unknown } | null = null;
  const relay = new WindowRelay({
    setTimer: systemClock.setTimer,
    ...(options.sweepMs !== undefined ? { sweepMs: options.sweepMs } : {}),
    connect: async () => {
      const attempt = async () => {
        const info = await readBridgeInfo(options.userData, "serve");
        if (info?.url === undefined) return null;
        return openWindow(info.url, info.token, options.view).catch(() => null);
      };
      const socket = await attempt();
      if (socket) return socket;
      if (startFailure && Date.now() - startFailure.at < START_RETRY_MS) throw startFailure.error;
      await options.startServe().catch((error: unknown) => {
        startFailure = { at: Date.now(), error };
        throw error;
      });
      startFailure = null;
      const started = await attempt();
      if (!started) throw new Error("Arcue in the browser started but does not take the view's window.");
      return started;
    },
  });
  const server = new McpServer(
    { name: "arcue", version: options.version },
    {
      instructions: [
        "Arcue is an app where people pin or paint comments on 3D models at a frame. These tools list the models open in Arcue, read a model's comments with their screenshots, send its queued comments as a round, show the model at a clip and frame, render screenshots, and resolve or reopen comments.",
        options.core === undefined
          ? `Paths are model files, absolute or relative to ${options.cwd}.`
          : "Paths are model files' absolute paths, as Arcue's notes and list_models give them.",
        "A comment's vertex numbers count the file's own vertices, in the file's order.",
      ].join(" "),
    },
  );

  const pathInput = pathInputFor(options.core !== undefined);

  server.server.onclose = () => relay.dispose();
  /**
   * The client renders the view, so `open_model` shows the model there, through Arcue in the browser. A server kept to
   * one core shows models in that core's windows instead.
   */
  const showsViews = () =>
    options.core === undefined &&
    (getUiCapability(server.server.getClientCapabilities())?.mimeTypes?.includes(RESOURCE_MIME_TYPE) ?? false);

  registerAppResource(
    server,
    "Arcue view",
    MCP_VIEW_URI,
    { description: "The page that apps showing MCP Apps render for open_model. It holds no data." },
    async () => ({
      contents: [
        {
          uri: MCP_VIEW_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await options.viewHtml(),
          _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Arcue card",
    CARD_URI,
    { description: "The page that apps showing MCP Apps render for get_comments and inspect_model. It holds no data." },
    async () => ({
      contents: [
        {
          uri: CARD_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await options.cardHtml(),
          _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
        },
      ],
    }),
  );

  server.registerTool(
    "list_models",
    {
      title: "List the models open in Arcue",
      description:
        "List the models open in Arcue, with the number of comments of each status. Starts nothing: without Arcue running, there are none.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const models = new Map<string, { path: string; status: AssetSummary["status"]; comments: Counts | null }>();
      for (const kind of options.core ? [options.core] : (["serve", "desktop"] as const)) {
        const connection = await connectToCore(options.userData, kind);
        if (!connection) continue;
        try {
          const { assets } = await connection.client.query("asset.list", {});
          for (const asset of assets) {
            if (models.has(asset.path)) continue;
            const review =
              asset.version === null ? null : await connection.client.query("review.get", { assetId: asset.assetId });
            models.set(asset.path, {
              path: asset.path,
              status: asset.status,
              comments: review ? countsOf(review.comments) : null,
            });
          }
        } finally {
          connection.close();
        }
      }
      if (models.size === 0) return result(text("No models are open in Arcue."));
      const head = models.size === 1 ? "1 model is open in Arcue." : `${models.size} models are open in Arcue.`;
      return result(text(head), text(JSON.stringify([...models.values()])));
    },
  );

  registerAppTool(
    server,
    "inspect_model",
    {
      title: "Inspect a model",
      description:
        "Read a model file without opening it in Arcue: format, exporter, axes, height, meshes with their triangles, parts, bones, materials and missing textures, clips, the files its composition adds, and import warnings. json gives the full result, with each mesh's vertex count and every bone.",
      inputSchema: z.object({
        path: pathInput,
        json: z.boolean().default(false).describe("Return the full result as JSON."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: CARD_URI } },
    },
    async ({ path, json }) => {
      const file = await modelFile(options, path);
      let workerError: unknown = null;
      const inspection = await inspectFile(file, {
        importWorkerEntry: options.importWorkerEntry,
        userData: options.userData,
        onError: (error) => {
          workerError ??= error;
        },
      }).catch((error: unknown) => {
        throw workerError ?? error;
      });
      return carded(
        inspectionCard(file, inspection),
        text(json ? JSON.stringify(inspection) : formatInspection(inspection)),
      );
    },
  );

  registerAppTool(
    server,
    "open_model",
    {
      title: "Show a model in Arcue",
      description:
        "Show a model in Arcue, at a clip and frame when given: in apps that show MCP Apps, in Arcue's view in the conversation; elsewhere in this session's page of Arcue in the browser, or in the Arcue desktop app. The result says where, with the page's address when it is not open yet.",
      inputSchema: z.object({
        path: pathInput,
        clip: clipInput.optional(),
        frame: frameInput.optional(),
        move: z.boolean().default(false).describe("Take the model from another session's view when one shows it."),
        compare: z
          .boolean()
          .default(false)
          .describe(
            options.chatId
              ? "Compare the latest export with this turn's starting version. Returns before and after images and measured movement at rest and at the requested frame. Defaults to the saved frame and camera. Includes edits by any writer."
              : "Read the file again and show it beside the earlier version with the same camera. Reports movement at rest. Open the model before changing it.",
          ),
        turn: chatMessageIdSchema
          .optional()
          .describe(
            "In Arcue chat, the originating message id from the comparison note. Defaults to the active turn on this model.",
          ),
        expectedVersion: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("In Arcue chat, only compare if the latest export has this version id."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: MCP_VIEW_URI } },
    },
    async ({ path, clip, frame, move, compare, turn, expectedVersion }, { mcpReq: { signal } }) => {
      if ((!compare || !options.chatId) && (turn !== undefined || expectedVersion !== undefined))
        throw new Error("A turn or expectedVersion requires compare in an Arcue chat.");
      const file = await modelFile(options, path);
      const here = showsViews();
      if (here) await relay.sweep();
      return withCore(
        options,
        (core) =>
          leased(leases, core, file, true, async () => {
            const open = await openAsset(core, file);
            if (compare && options.chatId) {
              const { assetId, shown } = await openInView(core, { path: open?.path ?? file, view: options.view, move });
              if (shown === "held") throw new Error("Open a window showing the model before comparing.");
              if (!open || open.version === null) await loaded(core.client, assetId, options.loadTimeoutMs, signal);
              const scope = { assetId, chatId: options.chatId, ...(turn ? { message: turn } : {}) };
              const start = await core.client.query("chat.comparison", scope);
              if (start.chatId !== scope.chatId || (turn && start.message !== turn))
                throw new Error("The comparison belongs to another turn.");
              const { asset } = await versionBefore(core.client, assetId, start, expectedVersion);
              const name =
                clip === undefined || clip === start.clip
                  ? start.clip
                  : await clipNamed(core.client, asset, clip, frame);
              const at = frame ?? (name === start.clip ? start.frame : 0);
              const { before, after, comparison } = await compareTurn(core.client, asset, start, name, at);
              if ((await core.client.query("chat.comparison", scope)).message !== start.message)
                throw new Error("The active turn changed. Compare again.");
              if (before.length + after.length > MAX_IMAGE_BYTES)
                throw new Error("The comparison images exceed the tool's size limit.");
              const lines = [
                `Arcue shows ${asset.name}, version ${asset.version}. The images show the start of the turn and the latest export, in order.`,
                describeDiff(comparison.rest),
                ...(comparison.posed ? [describeDiff(comparison.posed)] : []),
              ];
              return {
                ...result(text(lines.join("\n")), image(before), image(after)),
                structuredContent: { comparison },
              };
            }
            let before: Awaited<ReturnType<typeof versionBefore>> | null = null;
            let compared: string | null = null;
            if (compare) {
              try {
                if (!open) throw noEarlierVersion(basename(file));
                before = await versionBefore(core.client, open.assetId);
              } catch (error) {
                compared = compareFailure(error);
              }
            }
            const at = open?.path ?? file;
            let named = clip;
            if (clip !== undefined) {
              const { assetId } = open ?? (await openInView(core, { path: at, view: options.view, move }));
              await loaded(core.client, assetId, options.loadTimeoutMs, signal);
              named = await clipNamed(core.client, { assetId, name: basename(file) }, clip, frame);
            }
            const input: CommandInput<"asset.openInView"> = {
              path: at,
              view: options.view,
              move,
              ...(named !== undefined ? { clip: named } : {}),
              ...(frame !== undefined ? { frame } : {}),
            };
            const { assetId, shown } = await openInView(core, input);
            const moment =
              named !== undefined
                ? ` at clip "${named}"${frame !== undefined ? `, frame ${frame}` : ""}`
                : frame !== undefined
                  ? ` at frame ${frame}`
                  : "";
            const name = `${basename(file)}${moment}`;
            if (here) {
              const { assets } = await core.client.query("asset.list", {});
              const shownPath = assets.find((asset) => asset.assetId === assetId)?.path ?? fromNativePath(file);
              lastShown = Math.max(Date.now(), lastShown + 1);
              shownAt.set(shownPath, lastShown);
              const shownLine = `Arcue shows ${name} as ${assetId} in its view in this conversation.`;
              if (before !== null) {
                compared = await describeChange(core.client, before.asset, before.version).catch(compareFailure);
              }
              return viewResult(
                {
                  path: shownPath,
                  assetId,
                  shownAt: lastShown,
                  ...(named !== undefined ? { clip: named } : {}),
                  ...(frame !== undefined ? { frame } : {}),
                  ...(before !== null ? { compare: before.version } : {}),
                },
                text(compared === null ? shownLine : `${shownLine}\n${compared}`),
              );
            }
            const lines = startedLine(core);
            if (shown === "view") lines.push(`Arcue shows ${name} in this session's page as ${assetId}.`);
            else if (shown === "window" && core.page !== null) {
              lines.push(
                `Arcue shows ${name} as ${assetId} in another of its pages, since this session's page is not open: ${core.page}`,
              );
            } else if (shown === "window") lines.push(`Arcue shows ${name} in the Arcue app as ${assetId}.`);
            else if (core.page !== null) {
              lines.push(`Arcue holds ${name} as ${assetId} until this session's page opens: ${core.page}`);
            } else lines.push(`Arcue holds ${name} as ${assetId} until one of its windows opens.`);
            if (before !== null && shown !== "held") {
              compared = await compareInView(core.client, before.asset, before.version).catch(compareFailure);
            } else if (before !== null) compared = "Call open_model with compare again once a window shows it.";
            if (compared !== null) lines.push(compared);
            return result(text(lines.join("\n")));
          }),
        here ? "serve" : "open",
      );
    },
  );

  const windowChannel = server.registerTool(
    WINDOW_CHANNEL_TOOL,
    {
      title: "Carry the view's window",
      description:
        "Carries the messages between Arcue's view in the conversation and Arcue in the browser. Only the view calls it.",
      inputSchema: windowChannelInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ op, channel, path, shownAt: at, seq, from, pieces }, { mcpReq: { signal } }) => {
      if (op === "open") {
        const isLatest = () => path === undefined || at === undefined || at >= (shownAt.get(path) ?? 0);
        if (path !== undefined && isLatest()) await relay.sweep();
        const id = await relay.open();
        const latest = isLatest();
        if (path !== undefined && at !== undefined && latest && (shownAt.has(path) || shownAt.size < MAX_SHOWN)) {
          shownAt.set(path, at);
        }
        const fresh = at === undefined || !opened.has(at);
        if (at !== undefined && fresh) {
          opened.add(at);
          if (opened.size > MAX_SHOWN) opened.delete(opened.values().next().value ?? at);
        }
        return channelResult({ channel: id, latest, fresh });
      }
      if (channel === undefined) throw new Error(`${op} needs the channel.`);
      if (op === "send") return channelResult({ next: relay.send(channel, seq ?? 0, pieces ?? []) });
      if (op === "receive") return channelResult(await relay.receive(channel, from ?? 0, signal));
      relay.close(channel);
      return channelResult({});
    },
  );
  /** Only an app that shows the view lists the tool, which only the view calls. */
  windowChannel.disable();
  server.server.oninitialized = () => {
    if (showsViews()) windowChannel.enable();
  };

  registerAppTool(
    server,
    "get_comments",
    {
      title: "Read a model's comments",
      description:
        "List the review comments on a model, with their screenshots: each comment's id, status, rounds, messages, clip and frame, the mesh, vertices and bones it points at, the camera, and the frames of any ghosts in its screenshot. A draft waits in the reviewer's queue, sent went to the agent in a round, and resolved was fixed. Opens the model in Arcue when it is not open.",
      inputSchema: z.object({
        path: pathInput,
        status: z
          .array(z.enum(["draft", "sent", "resolved"]))
          .min(1)
          .default(["draft", "sent"])
          .describe("The statuses to list."),
        comments: z.array(commentInput).min(1).optional().describe("List only these comments, whatever their status."),
        screenshots: z
          .boolean()
          .default(true)
          .describe(`Add the screenshots of up to ${MAX_SCREENSHOTS} comments; the result says how many it left out.`),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: CARD_URI } },
    },
    async ({ path, status, comments, screenshots }) => {
      const file = await modelFile(options, path);
      return withCore(options, (core) =>
        withModel(core, file, options, leases, async (asset) => {
          const review = await core.client.query("review.get", { assetId: asset.assetId });
          const missing = comments?.find((id) => !review.comments.some((entry) => entry.id === id));
          if (missing !== undefined) throw new Error(`${asset.name} has no comment ${missing}.`);
          const listed = sorted(review.comments).filter((comment) =>
            comments ? comments.includes(comment.id) : status.includes(comment.status),
          );
          const content: (TextContent | ImageContent)[] = [
            text([...startedLine(core), summaryLine(asset.name, review, listed)].join("\n")),
          ];
          const card = commentsCard(file, asset.name, review, listed);
          if (listed.length === 0) return carded(card, ...content);
          content.push(text(JSON.stringify(listed.map(commentEntry))));
          if (screenshots) {
            const shots = listed
              .filter((comment) => comment.context.screenshot !== null)
              .map((comment) => ({ id: comment.id, label: comment.id }));
            const { content: images, ids, left } = await screenshotsOf(core.client, asset.assetId, shots);
            content.push(...images);
            card.screenshots = ids;
            if (left > 0) content.push(text(`${leftOut(left)} Pass their ids as comments to get them.`));
          }
          return carded(card, ...content);
        }),
      );
    },
  );

  server.registerTool(
    "send_round",
    {
      title: "Send the queued comments",
      description:
        "Send the comments in a model's queue as the next round, as Arcue's copy button does, and return the round's prompt with the screenshots and each comment's id. The comments become sent. Send only when the user asks. The prompt names the round's folder, whose round.json has each comment's exact vertices, positions, bones and camera; get_comments gives them too.",
      inputSchema: z.object({ path: pathInput }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ path }, { mcpReq: { signal } }) => {
      const file = await modelFile(options, path);
      return withCore(options, (core) =>
        withModel(core, file, options, leases, async (asset) => {
          const empty = () =>
            result(text([...startedLine(core), `${asset.name} has no comments in its queue.`].join("\n")));
          const before = await core.client.query("review.get", { assetId: asset.assetId });
          if (before.queue.length === 0) return empty();
          const current = await loaded(core.client, asset.assetId, options.loadTimeoutMs, signal);
          signal.throwIfAborted();
          let copy: CommandOutput<"round.copy">;
          try {
            copy = await core.client.execute("round.copy", { assetId: asset.assetId, clipboard: false });
          } catch (error) {
            const after = await core.client.query("review.get", { assetId: asset.assetId });
            if (after.queue.length === 0) return empty();
            throw error;
          }
          const review = await core.client.query("review.get", { assetId: asset.assetId });
          const ids = review.rounds.find((entry) => entry.number === copy.round)?.comments ?? [];
          const shots = ids.flatMap((id, index) =>
            review.comments.find((entry) => entry.id === id)?.context.screenshot
              ? [{ id, label: `comment ${index + 1}` }]
              : [],
          );
          const { content: images, left } = await screenshotsOf(core.client, asset.assetId, shots);
          const notes = [
            ...startedLine(core),
            ...staleLine(current),
            `The round's comments by number: ${ids.map((id, index) => `${index + 1} ${id}`).join(", ")}.`,
            ...(copy.copiedToClipboard ? ["Arcue also copied the prompt to the clipboard."] : []),
            ...(left > 0 ? [`${leftOut(left)} get_comments with their ids gives them.`] : []),
          ];
          const round: RoundMeta = { round: copy.round, comments: ids };
          return {
            ...result(text(copy.prompt), ...images, text(notes.join("\n"))),
            _meta: { [ROUND_META_KEY]: round },
          };
        }),
      );
    },
  );

  server.registerTool(
    "resolve_comment",
    {
      title: "Resolve a comment",
      description:
        "Mark a sent comment resolved: the model's new version fixed it. Resolve only when the user asks or confirms the fix. A resolved comment stays resolved.",
      inputSchema: z.object({ path: pathInput, comment: commentInput }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path, comment }) => {
      const file = await modelFile(options, path);
      return withCore(options, (core) =>
        withModel(core, file, options, leases, async (asset) => {
          const review = await core.client.query("review.get", { assetId: asset.assetId });
          const found = review.comments.find((entry) => entry.id === comment);
          if (!found) throw new Error(`${asset.name} has no comment ${comment}.`);
          if (found.status === "resolved") return result(text(`${comment} on ${asset.name} is already resolved.`));
          await core.client.execute("comment.resolve", { assetId: asset.assetId, commentId: comment });
          return result(text(`Resolved ${comment} on ${asset.name}.`));
        }),
      );
    },
  );

  server.registerTool(
    "reopen_comment",
    {
      title: "Reopen a comment",
      description:
        "Return a sent or resolved comment to the model's queue with a follow-up message, when its fix did not work. The next round sends it again. Reopen only when the user asks, with what they say is still wrong.",
      inputSchema: z.object({
        path: pathInput,
        comment: commentInput,
        text: z.string().trim().min(1).describe("What is still wrong."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ path, comment, text: message }) => {
      const file = await modelFile(options, path);
      return withCore(options, (core) =>
        withModel(core, file, options, leases, async (asset) => {
          await core.client.execute("comment.reopen", { assetId: asset.assetId, commentId: comment, text: message });
          return result(text(`Reopened ${comment} on ${asset.name}. It waits in the queue with the follow-up.`));
        }),
      );
    },
  );

  server.registerTool(
    "screenshot",
    {
      title: "Render a screenshot",
      description:
        "Render the model as Arcue's view shows it and return the PNG: as on screen, at a clip and frame, or at a comment's time and camera, on the model's current version. Needs an Arcue window that shows the model; open_model shows it.",
      inputSchema: z.object({
        path: pathInput,
        comment: commentInput.optional().describe("Render at this comment's time and camera."),
        clip: clipInput.optional(),
        frame: frameInput.optional(),
        width: z.int().min(16).max(2048).default(1280),
        height: z.int().min(16).max(2048).default(720),
        ghosts: z
          .enum(["around", "across", "none"])
          .optional()
          .describe(
            "Draw the clip's poses at other frames as see-through ghosts, teal before the frame and lilac after it: around the frame, or across the clip or its range. Left out, draws the ghosts the view shows.",
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path, comment, clip, frame, width, height, ghosts }, { mcpReq: { signal } }) => {
      const file = await modelFile(options, path);
      return withCore(options, (core) =>
        leased(leases, core, file, true, async () => {
          const open = await openAsset(core, file);
          const asset = open ?? {
            ...(await openInView(core, { path: file, view: options.view, move: false })),
            name: basename(file),
          };
          const current = await loaded(core.client, asset.assetId, options.loadTimeoutMs, signal);
          let time: TimeSelection | undefined;
          let camera: Comment["camera"] | undefined;
          if (comment !== undefined) {
            const review = await core.client.query("review.get", { assetId: asset.assetId });
            const found = review.comments.find((entry) => entry.id === comment);
            if (!found) throw new Error(`${asset.name} has no comment ${comment}.`);
            time = selectionOf(found.time);
            camera = found.camera;
          }
          if (clip !== undefined || frame !== undefined) {
            const onScreen =
              clip ?? clipOf(time) ?? (await core.client.query("viewState.get", { assetId: asset.assetId }))?.clip;
            if (onScreen === undefined || onScreen === null) throw new Error("A frame needs a clip.");
            const at = frame ?? (clip !== undefined ? frameOf(time) : undefined) ?? 0;
            time = { kind: "frame", clip: await clipNamed(core.client, asset, onScreen, at), frame: at };
          }
          const input: CommandInput<"view.screenshot"> = {
            assetId: asset.assetId,
            width,
            height,
            ...(time !== undefined ? { time } : {}),
            ...(camera !== undefined ? { camera } : {}),
            ...(ghosts !== undefined ? { ghosts: ghosts === "none" ? null : { mode: ghosts } } : {}),
          };
          const shot = await screenshotWhenReady(core, asset.name, input, signal);
          const ghostLine = shot.ghosts ? ghostFramesText(shot.ghosts) : null;
          const asked = ghosts === "around" || ghosts === "across";
          const lines = [
            ...staleLine(current),
            ...(ghostLine ? [`Ghosts, the clip's poses at other frames: ${ghostLine}.`] : []),
            ...(asked && !ghostLine ? ["No ghosts: no other frames of a clip to draw."] : []),
            `${asset.name}${timeLabel(time)}:`,
          ];
          return result(text(lines.join("\n")), image(shot.png));
        }),
      );
    },
  );

  if (options.core !== undefined) {
    server.registerTool(
      "remember_blender",
      {
        title: "Remember where Blender is",
        description:
          "Tell Arcue where Blender is on this computer when Arcue said it found none and you found it, so that Arcue tells later chats. Arcue checks by its files, without running it, that it is Blender, and answers its version.",
        inputSchema: z.object({
          program: z
            .string()
            .trim()
            .min(1)
            .describe("Blender's program or macOS app, by its absolute path, such as /Applications/Blender.app."),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ program }) =>
        withCore(options, async (core) => {
          const found = await core.client.execute("blender.remember", { path: program });
          return result(text(`Arcue keeps Blender ${found.version} at ${found.path} and tells later chats of it.`));
        }),
    );
  }

  return server;
}

/** Runs the server on stdin and stdout until the client closes stdin. */
export async function serveMcp(
  options: Omit<ArcueMcpOptions, "view"> & { view: string | null },
  streams: { stdin: Readable; stdout: Writable } = {
    stdin: process.stdin,
    stdout: process.stdout,
  },
): Promise<void> {
  const server = createArcueMcpServer({ ...options, view: options.view ?? DEFAULT_VIEW });
  const { promise: closed, resolve: close } = Promise.withResolvers<void>();
  const disposeRelay = server.server.onclose;
  server.server.onclose = () => {
    disposeRelay?.();
    close();
  };
  await server.connect(new StdioServerTransport(streams.stdin, streams.stdout));
  await closed;
}

async function modelFile(options: Pick<ArcueMcpOptions, "cwd" | "core">, path: string): Promise<string> {
  if (options.core !== undefined && !isAbsolute(path)) {
    throw new Error(`${path} is not an absolute path. Give the model's absolute path, as list_models gives it.`);
  }
  const given = resolve(options.cwd, path);
  const file = await stat(given).catch(() => null);
  if (!file?.isFile()) throw new Error(`${given} is not a file.`);
  if (!MODEL_FILE_EXTENSIONS.includes(extname(given).toLowerCase())) {
    throw new Error(`${given} is not a model. Arcue opens ${MODEL_FILE_EXTENSIONS.join(" and ")} files.`);
  }
  return realpath(given);
}

/**
 * Connects to the core `arcue open` would use for the view, and starts Arcue in the browser where `arcue open` would
 * say to.
 */
async function withCore<Value>(
  options: ArcueMcpOptions,
  work: (core: Core) => Promise<Value>,
  to: "open" | "serve" = "open",
): Promise<Value> {
  let started = false;
  const pinned = async (kind: CoreKind) => {
    const connection = await connectToCore(options.userData, kind);
    if (!connection) {
      throw new Error(kind === "serve" ? "Arcue in the browser is not running." : "The Arcue app is not running.");
    }
    return { connection, kind };
  };
  const route = async () => {
    try {
      return await connectForOpen(options.userData, options.view);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("arcue serve --detach")) throw error;
    }
    await options.startServe();
    started = true;
    return connectForOpen(options.userData, options.view);
  };
  const toServe = async () => {
    const running = await connectToCore(options.userData, "serve");
    if (running) return { connection: running, kind: "serve" as const };
    await options.startServe();
    started = true;
    const connection = await connectToCore(options.userData, "serve");
    if (!connection) throw new Error("Arcue in the browser did not start.");
    return { connection, kind: "serve" as const };
  };
  const { connection, kind } = await (options.core ? pinned(options.core) : to === "serve" ? toServe() : route());
  const url = kind === "serve" ? connection.info.url : undefined;
  const core: Core = {
    client: connection.client,
    kind,
    page: url !== undefined ? viewAddress(url, options.view) : null,
    started,
  };
  try {
    return await work(core);
  } catch (error) {
    if (!(error instanceof ArcueError) || error.code !== "disconnected") throw error;
    throw new Error(
      kind === "serve"
        ? "Arcue in the browser stopped during the call. Try again."
        : "Arcue quit during the call. Try again.",
    );
  } finally {
    connection.close();
  }
}

function startedLine(core: Core): string[] {
  return core.started && core.page !== null ? [`Started Arcue in the browser. This session's page: ${core.page}`] : [];
}

function staleLine(asset: AssetSummary): string[] {
  return asset.status === "failed"
    ? [`Arcue could not load the latest ${asset.name} and uses the version it loaded before: ${asset.error}`]
    : [];
}

async function openInView(
  core: Core,
  input: CommandInput<"asset.openInView">,
): Promise<{ assetId: string; shown: "view" | "window" | "held" }> {
  try {
    return await core.client.execute("asset.openInView", input);
  } catch (error) {
    if (!(error instanceof ArcueError)) throw error;
    if (error.code === "unknown-command") throw new Error(OLDER_CORE);
    if (error.code === "conflict" && !input.move) {
      throw new Error(`${error.message} Pass move to show it in this session's view instead.`);
    }
    throw error;
  }
}

/** The open asset of the file, also when it was opened through another path to it. */
async function openAsset(core: Core, file: string): Promise<AssetSummary | undefined> {
  const { assets } = await core.client.query("asset.list", {});
  const path = fromNativePath(file);
  const same = assets.find((asset) => asset.path === path);
  if (same) return same;
  for (const asset of assets) {
    if ((await realpath(asset.path).catch(() => null)) === file) return asset;
  }
  return undefined;
}

/** The tool calls on each file's model, and the model they opened for themselves alone. */
type Leases = Map<string, Lease>;

interface Lease {
  calls: number;
  opened: string | null;
  /** A call that shows the model ran, so the model stays open. */
  keep: boolean;
  closing: Promise<void> | null;
}

/** Runs `work` as one of the calls on the file's model; the last of them closes the model they opened for themselves. */
async function leased<Value>(
  leases: Leases,
  core: Core,
  file: string,
  keep: boolean,
  work: (lease: Lease) => Promise<Value>,
): Promise<Value> {
  let lease = leases.get(file);
  while (lease?.closing) {
    await lease.closing;
    lease = leases.get(file);
  }
  if (!lease) {
    lease = { calls: 0, opened: null, keep: false, closing: null };
    leases.set(file, lease);
  }
  lease.calls++;
  lease.keep ||= keep;
  try {
    return await work(lease);
  } finally {
    lease.calls--;
    if (lease.calls === 0) {
      const { opened } = lease;
      if (opened === null || lease.keep) leases.delete(file);
      else {
        lease.closing = core.client
          .execute("asset.close", { assetId: opened })
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => leases.delete(file));
        await lease.closing;
      }
    }
  }
}

/**
 * Runs `work` on the file's open asset. When no window has it, it opens the file for the view, and the last call on it
 * closes it again unless this session's page shows it, so that it holds no model for a page nobody opened.
 */
async function withModel<Value>(
  core: Core,
  file: string,
  options: ArcueMcpOptions,
  leases: Leases,
  work: (asset: { assetId: string; name: string }) => Promise<Value>,
): Promise<Value> {
  return leased(leases, core, file, false, async (lease) => {
    const open = await openAsset(core, file);
    if (open) return work(open);
    const { assetId, shown } = await openInView(core, { path: file, view: options.view, move: false });
    if (shown !== "view") lease.opened = assetId;
    return work({ assetId, name: basename(file) });
  });
}

/**
 * Renders a screenshot, waiting while the window's 3D view gets the model ready, and says what to do when no window
 * shows it.
 */
async function screenshotWhenReady(
  core: Core,
  name: string,
  input: CommandInput<"view.screenshot">,
  signal: AbortSignal,
): Promise<CommandOutput<"view.screenshot">> {
  const deadline = Date.now() + VIEW_READY_MS;
  for (;;) {
    try {
      return await core.client.execute("view.screenshot", input);
    } catch (error) {
      if (!(error instanceof ArcueError) || error.code !== "unavailable") throw error;
      if (error.message.endsWith("is not ready.") && Date.now() < deadline) {
        await sleep(LOAD_POLL_MS, undefined, { signal });
        continue;
      }
      if (!error.message.startsWith("No window shows")) throw error;
      throw new Error(
        core.page !== null
          ? `No page shows ${name}. Open this session's page, ${core.page}, and keep it open, then try again.`
          : `No window shows ${name}. Show it with open_model, then try again.`,
      );
    }
  }
}

/** The asset once it has loaded and no reload is under way. A failed reload keeps the version loaded before it. */
async function loaded(
  client: CoreClient,
  assetId: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<AssetSummary> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const { assets } = await client.query("asset.list", {});
    const asset = assets.find((entry) => entry.assetId === assetId);
    if (!asset) throw new Error("Arcue closed the model.");
    if (asset.status === "failed" && asset.version === null) {
      throw new Error(`Arcue could not load ${asset.name}: ${asset.error}`);
    }
    if (asset.status !== "loading" && asset.version !== null) return asset;
    if (Date.now() >= deadline) throw new Error(`${asset.name} is still loading. Try again once it has loaded.`);
    await sleep(LOAD_POLL_MS, undefined, { signal });
  }
}

/** The clip by its name in the file, or by its display name when only one clip has it, checking the frame. */
async function clipNamed(
  client: CoreClient,
  asset: { assetId: string; name: string },
  clip: string,
  frame: number | undefined,
): Promise<string> {
  const { scene } = await client.query("scene.get", { assetId: asset.assetId });
  const byDisplayName = scene.clips.filter((entry) => entry.displayName === clip);
  const found =
    scene.clips.find((entry) => entry.name === clip) ?? (byDisplayName.length === 1 ? byDisplayName[0] : undefined);
  if (!found) {
    const names = scene.clips.map((entry) => `"${entry.name}"`).join(", ");
    throw new Error(`${asset.name} has no clip "${clip}". ${names ? `Its clips: ${names}.` : "It has no clips."}`);
  }
  if (frame !== undefined && frame >= found.frameCount) {
    throw new Error(`"${found.name}" has frames 0 to ${found.frameCount - 1}.`);
  }
  return found.name;
}

function sorted(comments: readonly Comment[]): Comment[] {
  return [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

type Counts = Record<Comment["status"], number>;

function countsOf(comments: readonly Comment[]): Counts {
  const counts: Counts = { draft: 0, sent: 0, resolved: 0 };
  for (const comment of comments) counts[comment.status]++;
  return counts;
}

function summaryLine(name: string, review: ReviewFile, listed: readonly Comment[]): string {
  if (review.comments.length === 0) return `${name} has no comments.`;
  const counts = Object.entries(countsOf(review.comments))
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${count} ${status}`);
  const total = review.comments.length;
  const head = `${name} has ${total} ${total === 1 ? "comment" : "comments"}: ${counts.join(", ")}.`;
  return listed.length === total ? head : `${head} ${listed.length} listed.`;
}

function commentEntry(comment: Comment) {
  const messages = [comment.text, ...comment.followUps.map((followUp) => followUp.text)];
  const { context, target } = comment;
  return {
    id: comment.id,
    status: comment.status,
    rounds: comment.rounds,
    text: messages.at(-1) ?? comment.text,
    ...(messages.length > 1 ? { earlierMessages: messages.slice(0, -1) } : {}),
    time: timeEntry(comment.time),
    target:
      target === null
        ? null
        : target.kind === "surface"
          ? { kind: "point", mesh: target.mesh, vertices: target.vertices, weights: target.weights }
          : { kind: "region", mesh: target.mesh, vertices: target.vertices, vertexCount: context.vertexCount },
    ...(target !== null ? { anchorState: comment.anchorState, anchorVersion: comment.anchorVersion } : {}),
    bones: context.bones,
    view: context.viewLabel,
    camera: comment.camera,
    screenshot: context.screenshot !== null,
    ...(comment.ghosts ? { ghosts: comment.ghosts } : {}),
    ...(comment.parts ? { parts: comment.parts } : {}),
    ...(comment.warning ? { warning: comment.warning } : {}),
  };
}

function timeEntry(time: Comment["time"]) {
  if (time.kind === "none") return null;
  if (time.kind === "frame") return { clip: time.clip, frame: time.frame };
  return { clip: time.clip, frames: [time.start, time.end] };
}

function selectionOf(time: Comment["time"]): TimeSelection {
  if (time.kind === "none") return { kind: "none" };
  if (time.kind === "frame") return { kind: "frame", clip: time.clip, frame: time.frame };
  return { kind: "range", clip: time.clip, start: time.start, end: time.end };
}

function clipOf(time: TimeSelection | undefined): string | undefined {
  return time === undefined || time.kind === "none" ? undefined : time.clip;
}

function frameOf(time: TimeSelection | undefined): number | undefined {
  if (time === undefined || time.kind === "none") return undefined;
  return time.kind === "frame" ? time.frame : time.start;
}

function timeLabel(time: TimeSelection | undefined): string {
  if (time === undefined) return " as on screen";
  if (time.kind === "none") return " in the rest pose";
  if (time.kind === "frame") return ` at clip "${time.clip}", frame ${time.frame}`;
  return ` at clip "${time.clip}", frame ${time.start}`;
}

function commentsCard(file: string, name: string, review: ReviewFile, listed: readonly Comment[]): CommentsCardData {
  return {
    card: "comments",
    path: file,
    name,
    counts: countsOf(review.comments),
    queued: review.queue.length,
    comments: listed.map(cardComment),
    screenshots: [],
  };
}

function cardComment(comment: Comment): CardComment {
  const { time } = comment;
  return {
    id: comment.id,
    status: comment.status,
    text: comment.followUps.at(-1)?.text ?? comment.text,
    moment:
      time.kind === "none"
        ? null
        : time.kind === "frame"
          ? `${time.clipDisplayName}, frame ${time.frame}`
          : `${time.clipDisplayName}, frames ${time.start} to ${time.end}`,
    hasScreenshot: comment.context.screenshot !== null,
  };
}

function inspectionCard(file: string, inspection: AssetInspection): InspectionCardData {
  return {
    card: "inspection",
    path: file,
    name: inspection.file.name,
    format: formatLabel(inspection),
    height: inspection.height,
    triangles: shownTriangles(inspection.parts),
    meshes: inspection.meshes
      .slice(0, CARD_LIST_LIMIT)
      .map((mesh) => ({ name: mesh.name, triangles: mesh.triangles, skinned: mesh.skinned })),
    meshCount: inspection.meshes.length,
    bones: inspection.bones.length,
    materials: inspection.materials.length,
    clips: inspection.clips
      .slice(0, CARD_LIST_LIMIT)
      .map((clip) => ({ name: clip.name, displayName: clip.displayName, frames: clip.frames })),
    clipCount: inspection.clips.length,
    warnings: inspection.warnings.map((warning) => ({ severity: warning.severity, message: warning.message })),
    prompt: inspection.warnings.length > 0 ? warningPrompt(inspection.file.path, inspection.warnings) : null,
  };
}

/** The triangles the model shows at its most detailed level, without collision helpers, sockets or hidden parts. */
function shownTriangles(parts: AssetInspection["parts"]): number {
  return parts
    .filter((part) => part.role === "model" && part.shownByDefault)
    .reduce((sum, part) => {
      const finest = Math.min(...part.levels.map((level) => level.level));
      return sum + (part.levels.find((level) => level.level === finest)?.triangles ?? 0);
    }, 0);
}

/**
 * The comments' screenshots, each after a line that names it, up to `MAX_SCREENSHOTS` and `MAX_IMAGE_BYTES`, and how
 * many it left out.
 */
async function screenshotsOf(
  client: CoreClient,
  assetId: string,
  shots: readonly { id: string; label: string }[],
): Promise<{ content: (TextContent | ImageContent)[]; ids: string[]; left: number }> {
  const content: (TextContent | ImageContent)[] = [];
  const ids: string[] = [];
  let bytes = 0;
  for (const [index, { id, label }] of shots.entries()) {
    if (ids.length === MAX_SCREENSHOTS) return { content, ids, left: shots.length - index };
    const png = await client.query("comment.screenshot", { assetId, commentId: id });
    if (png === null) continue;
    if (ids.length > 0 && bytes + png.byteLength > MAX_IMAGE_BYTES) return { content, ids, left: shots.length - index };
    content.push(text(`Screenshot of ${label}:`), image(png));
    ids.push(id);
    bytes += png.byteLength;
  }
  return { content, ids, left: 0 };
}

function leftOut(count: number): string {
  return count === 1
    ? "Left out the screenshot of 1 more comment."
    : `Left out the screenshots of ${count} more comments.`;
}
