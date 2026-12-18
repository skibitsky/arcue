import { z } from "zod";
import { agentStatusSchema, chatChangeSchema, chatIdSchema, chatModelSchema, chatSummarySchema } from "./agents";
import { assetIdSchema, assetSummarySchema } from "./assets";
import { blenderSetupSchema } from "./blender";
import { changeEntrySchema } from "./changes";
import type { EventDefinition } from "./definitions";
import { event } from "./definitions";
import { reviewCandidateSchema } from "./relink";
import { reviewFileSchema } from "./review";
import { settingsSchema } from "./settings";

export const events = {
  "agent.changed": event({
    description: "An agent's state, account, usage or problem changed.",
    payload: z.object({ status: agentStatusSchema }),
  }),
  "blender.changed": event({
    description: "Where getting Blender for chats' agents stands changed: a search, a download's progress or its end.",
    payload: z.object({ setup: blenderSetupSchema }),
  }),
  "chat.changed": event({
    description:
      "An agent chat changed. Apply the changes in order to the state chat.get returned, if `version` is past that state's version; the state's version becomes `version`. Each chat numbers its own changes one after another, so a version more than one past the state's means changes were missed: read the chat again.",
    payload: z.object({
      chatId: chatIdSchema,
      version: z.number().int().positive(),
      changes: z.array(chatChangeSchema),
    }),
  }),
  "chat.listed": event({
    description:
      "A chat started, came back after chat.delete, or changed how the list of chats shows it: its name, status, unread mark, models or time. Replaces the list's chat with its id.",
    payload: z.object({ chat: chatSummarySchema }),
  }),
  "chat.model": event({
    description:
      "A model that chats worked on was renamed or moved. The list's rows and the chats' states that name its key take its new name and path.",
    payload: z.object({ model: chatModelSchema }),
  }),
  "chat.removed": event({
    description: "A chat left the list of chats, as chat.delete takes it out.",
    payload: z.object({ chatId: chatIdSchema }),
  }),
  "asset.opened": event({
    description: "An asset was opened.",
    payload: z.object({ asset: assetSummarySchema }),
  }),
  "asset.updated": event({
    description: "An asset started loading, finished loading a new version, or failed to load.",
    payload: z.object({ asset: assetSummarySchema }),
  }),
  "asset.closed": event({
    description: "An asset was closed.",
    payload: z.object({ assetId: assetIdSchema }),
  }),
  "changes.updated": event({
    description:
      "An asset's changes changed: with change, its newest change was recorded or moved on, and replaces a change with its id or goes first; with null, Arcue let go of copies of earlier versions, so changes.list may show less.",
    payload: z.object({ assetId: assetIdSchema, change: changeEntrySchema.nullable() }),
  }),
  "review.changed": event({
    description: "An asset's review data changed and is saved on disk.",
    payload: z.object({ assetId: assetIdSchema, review: reviewFileSchema }),
  }),
  "review.relinked": event({
    description:
      "An asset took over an earlier review because its file was renamed or moved, by itself or through review.relink, asset.relink or asset.rename. from is the earlier model's absolute path.",
    payload: z.object({ assetId: assetIdSchema, from: z.string().min(1), automatic: z.boolean() }),
  }),
  "review.offered": event({
    description:
      "Arcue found an earlier review that may belong to the asset and offers it instead of moving it, because several reviews match or only the meshes do. review.relink takes the offer.",
    payload: z.object({ assetId: assetIdSchema, candidate: reviewCandidateSchema }),
  }),
  "round.copied": event({
    description: "A round was saved, and its prompt copied unless the caller took it.",
    payload: z.object({ assetId: assetIdSchema, round: z.int().positive() }),
  }),
  "settings.changed": event({
    description: "The app settings in effect changed, through settings.set in any Arcue or in settings.json on disk.",
    payload: z.object({ settings: settingsSchema }),
  }),
} satisfies Record<string, EventDefinition>;

export type Events = typeof events;
export type EventName = keyof Events;
export type EventPayload<Name extends EventName> = z.output<Events[Name]["payload"]>;

export function isEventName(name: string): name is EventName {
  return Object.hasOwn(events, name);
}
