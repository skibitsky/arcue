import { z } from "zod";
import {
  agentProviderIdSchema,
  chatAnswerSchema,
  chatIdSchema,
  chatMessageIdSchema,
  chatQueuedSchema,
  comparisonStartSchema,
} from "./agents";
import { cameraAnchorSchema, frameRangeSchema, indexSchema, spatialAnchorSchema, timeSelectionSchema } from "./anchors";
import { assetIdSchema, bytesSchema, commentIdSchema } from "./assets";
import { memberRoleSchema, textureSlotSchema } from "./composition";
import { computedContextSchema } from "./context";
import type { CommandDefinition } from "./definitions";
import { command } from "./definitions";
import { warningIdSchema, warningSubjectSchema } from "./import-warning";
import { settingsSchema } from "./settings";
import {
  displayModeSchema,
  ghostFramesSchema,
  ghostSettingsSchema,
  ghostViewSchema,
  MAX_GHOST_POSES,
  MAX_GHOSTS,
  MAX_PANES,
  partIdSchema,
  partViewSchema,
  viewLayoutSchema,
  viewStateSchema,
} from "./view-state";
import { viewNameSchema } from "./views";

const assetRef = { assetId: assetIdSchema };
const commentRef = { assetId: assetIdSchema, commentId: commentIdSchema };
const chatRef = { chatId: chatIdSchema };
const commentTextSchema = z.string().trim().min(1);
/** A clip's name in the file, such as "Armature|Charge". */
const clipNameSchema = z.string().min(1);
const versionIdSchema = z.string().min(1);
const comparedFrames = z.object({
  from: versionIdSchema,
  to: versionIdSchema,
  clip: clipNameSchema.nullable(),
  frame: indexSchema,
  camera: cameraAnchorSchema,
});
/** An absolute path, or one relative to the model's folder. */
const compositionMemberSchema = z.string().min(1);
const compositionOutput = z.object({
  /** The composition file the command wrote. */
  path: z.string().min(1),
});

export const commands = {
  "asset.open": command({
    description:
      "Open an asset in a tab, or focus its tab when it is already open. The calling window shows it, or for any other caller a window outside views; asset.openInView shows it in an agent session's view instead. The model loads with the files its composition lists. Optionally show a clip, by its name in the file, and a frame.",
    runsIn: "core",
    input: z.object({
      path: z.string().min(1),
      clip: clipNameSchema.optional(),
      frame: indexSchema.optional(),
      /** The view to start from when the asset was not open yet, as a window restoring its tabs passes it. */
      viewState: viewStateSchema.optional(),
    }),
    output: z.object({ assetId: assetIdSchema }),
  }),
  "asset.openInView": command({
    description:
      "Open an asset for an agent session's view, or focus its tab, as asset.open does. The view's page shows it. While that page is not connected, a desktop window outside views shows it, never a browser page, which may be another session's; with neither, the core holds the asset until the page connects. An asset shows in one view at a time: when another view has it, or a window outside views has it while this call would show or hold it for this view, the call fails with conflict, unless move takes the asset from there. A move never discards a comment box with unsaved text.",
    runsIn: "core",
    input: z.object({
      path: z.string().min(1),
      clip: clipNameSchema.optional(),
      frame: indexSchema.optional(),
      view: viewNameSchema,
      move: z.boolean().default(false),
    }),
    output: z.object({
      assetId: assetIdSchema,
      /** "view" when the view's page shows the asset, "window" when a desktop window outside views does, "held" while it waits for the page. */
      shown: z.enum(["view", "window", "held"]),
    }),
  }),
  "asset.close": command({
    description: "Close an asset's tab. Its review data stays on disk.",
    runsIn: "core",
    input: z.object(assetRef),
    output: z.void(),
  }),
  "asset.reload": command({
    description:
      "Parse the asset file and its composition's files again and swap in the new version. The previous version stays if parsing fails.",
    runsIn: "core",
    input: z.object(assetRef),
    output: z.object({ version: z.string() }),
  }),
  "asset.relink": command({
    description:
      "Point an open asset whose model file is gone at the file's new path, after a rename or move that Arcue could not follow by itself. Its review folder moves along, the asset keeps its id, and its tab takes the new name. Fails while the old file still exists, and when the new file has a review of its own.",
    runsIn: "core",
    input: z.object({ ...assetRef, path: z.string().min(1) }),
    output: z.void(),
  }),
  "asset.rename": command({
    description:
      "Rename an asset's model file in its folder, as a person asks from its tab, and its Unity .meta file with it. name is the new file name, with the model's extension. Its review moves along, the asset keeps its id, and its tab takes the new name. Fails when a file with that name exists, in any case, or another tab shows it.",
    runsIn: "core",
    internal: true,
    input: z.object({ ...assetRef, name: z.string().min(1).max(255) }),
    output: z.object({
      /** The model's new absolute path. */
      path: z.string().min(1),
    }),
  }),
  "comment.create": command({
    description: "Add a draft comment to the end of the asset's queue.",
    runsIn: "core",
    input: z.object({
      ...assetRef,
      text: commentTextSchema,
      /** The asset version the target and time were picked on. The core rejects a version that is no longer current. */
      version: versionIdSchema,
      time: timeSelectionSchema,
      target: spatialAnchorSchema.nullable(),
      camera: cameraAnchorSchema,
      context: computedContextSchema,
      screenshot: bytesSchema.nullable(),
      /** The parts the view showed. The core stores it only when it differs from the default view. */
      parts: partViewSchema.optional(),
      /** The frames of the ghosts the screenshot shows; absent or empty when it shows none. */
      ghosts: ghostFramesSchema.optional(),
    }),
    output: z.object({ commentId: commentIdSchema }),
  }),
  "comment.update": command({
    description:
      "Edit a draft comment. Fields left out keep their values. A change of time or target must bring a new context and screenshot, and the version they were picked on.",
    runsIn: "core",
    input: z
      .object({
        ...commentRef,
        text: commentTextSchema.optional(),
        version: versionIdSchema.optional(),
        time: timeSelectionSchema.optional(),
        target: spatialAnchorSchema.nullable().optional(),
        camera: cameraAnchorSchema.optional(),
        context: computedContextSchema.optional(),
        screenshot: bytesSchema.nullable().optional(),
        parts: partViewSchema.optional(),
        /** The frames of the ghosts the new screenshot shows; null when it shows none. */
        ghosts: ghostFramesSchema.nullable().optional(),
      })
      .refine(
        (input) =>
          (input.time === undefined && input.target === undefined) ||
          (input.context !== undefined && input.screenshot !== undefined && input.version !== undefined),
        { message: "A new time or target needs a new context, screenshot and version.", path: ["context"] },
      )
      .refine((input) => input.ghosts === undefined || input.screenshot !== undefined, {
        message: "Ghost frames come with the screenshot that shows them.",
        path: ["ghosts"],
      }),
    output: z.void(),
  }),
  "comment.delete": command({
    description: "Delete a draft comment.",
    runsIn: "core",
    input: z.object(commentRef),
    output: z.void(),
  }),
  "comment.resolve": command({
    description: "Mark a sent comment resolved: the new version of the file fixed it.",
    runsIn: "core",
    input: z.object(commentRef),
    output: z.void(),
  }),
  "comment.reopen": command({
    description: "Return a sent or resolved comment to the queue with a follow-up message.",
    runsIn: "core",
    input: z.object({ ...commentRef, text: commentTextSchema }),
    output: z.void(),
  }),
  "comment.createFromWarning": command({
    description:
      "Add a draft comment about an import warning, by its id from warning.list. Its text starts as the warning's message, and the prompt names the warning and its subject.",
    runsIn: "core",
    input: z.object({ ...assetRef, warningId: warningIdSchema }),
    output: z.object({ commentId: commentIdSchema }),
  }),
  "warning.dismiss": command({
    description:
      "Dismiss an import warning on this asset, by its id from warning.list. It stays dismissed across reloads; review.undo brings it back.",
    runsIn: "core",
    input: z.object({ ...assetRef, warningId: warningIdSchema }),
    output: z.void(),
  }),
  "warning.dismissAll": command({
    description: "Dismiss every import warning warning.list shows for the asset. review.undo brings them back.",
    runsIn: "core",
    input: z.object(assetRef),
    output: z.void(),
  }),
  "round.copy": command({
    description:
      "Save the asset's queue as the next round, mark its comments sent, and copy the prompt. With clipboard false, the clipboard stays as it is and the caller takes the prompt from the result.",
    runsIn: "core",
    input: z.object({ ...assetRef, clipboard: z.boolean().default(true) }),
    output: z.object({
      round: z.int().positive(),
      prompt: z.string(),
      copiedToClipboard: z.boolean(),
    }),
  }),
  "agent.check": command({
    description:
      "Start an agent's program when it is not running, as when the chat shows, and read where it stands; agent.changed reports it.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "agent.cancelSignIn": command({
    description: "Stop waiting for a sign-in that agent.connect started.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "agent.connect": command({
    description:
      "Set an agent up to chat in Arcue: download its program when needed, then use the account it is signed in to, or when it is signed out, start a sign-in whose address the window opens in the browser. With signIn false it stops before a sign-in, so the window can ask for one with its own button. The agent counts as connected once it is signed in to a plan that can use it; agent.changed reports the progress and settings.changed the result. Until the person sets an agent up or signs out, Arcue uses the account the agent's other apps on this computer are signed in to by itself.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema, signIn: z.boolean().default(true) }),
    output: z.object({ url: z.url().nullable() }),
  }),
  "agent.cancelInstall": command({
    description: "Stop downloading an agent's program, which agent.connect or agent.install started.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "agent.configure": command({
    description:
      "Choose the model an agent uses, and how hard it thinks, from those it offers. null goes back to the default, and a field left out stays as it is. An effort applies wherever the model in use offers it.",
    runsIn: "core",
    internal: true,
    input: z.object({
      provider: agentProviderIdSchema,
      model: z.string().min(1).max(200).nullable().optional(),
      effort: z.string().min(1).max(100).nullable().optional(),
    }),
    output: z.void(),
  }),
  "agent.signOut": command({
    description: "Sign out of an agent, which then is no longer connected in Arcue.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "agent.setUpWindowsSandbox": command({
    description:
      "Start an agent's one-time Windows sandbox setup, which keeps its commands to the person's folders and in which Windows asks the person to allow it; agent.changed reports how it goes.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "agent.skipWindowsSandbox": command({
    description: "Go on without an agent's Windows sandbox until Arcue starts again, as when Windows doesn't allow it.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "agent.install": command({
    description:
      "Download the agent's program Arcue supports for this computer, as when it is missing or outdated, then start it; agent.changed reports the progress.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "agent.restart": command({
    description: "Start an agent's program again, after it failed, stopped or was installed.",
    runsIn: "core",
    internal: true,
    input: z.object({ provider: agentProviderIdSchema }),
    output: z.void(),
  }),
  "blender.download": command({
    description:
      "Download the Blender Arcue supports from blender.org into Arcue's own folder, after the person asked for it, and check it against the checksum Arcue pins; a download that stopped picks up where it was. blender.changed reports the progress. Fails with unavailable where blender.org has no build for this computer.",
    runsIn: "core",
    internal: true,
    input: z.object({}),
    output: z.void(),
  }),
  "blender.cancelDownload": command({
    description:
      "Stop the Blender download blender.download started. What arrived stays, so the next download picks up there.",
    runsIn: "core",
    internal: true,
    input: z.object({}),
    output: z.void(),
  }),
  "blender.locate": command({
    description:
      "Keep a Blender the person showed Arcue, so that agents in chats run it: Arcue checks by its files, without running it, that it is Blender's program or app, and reads its version. Fails with invalid-input when the path isn't Blender or is in a folder where chats change files.",
    runsIn: "core",
    internal: true,
    input: z.object({ path: z.string().trim().min(1).max(4096) }),
    output: z.object({ path: z.string(), version: z.string() }),
  }),
  "blender.remember": command({
    description:
      "Keep a Blender that an agent found on this computer while Arcue knows none, so that agents in chats run it: Arcue checks by its files, without running it, that it is Blender's program or app, and reads its version. Chats hear of it with their next message. Fails with conflict when Arcue already knows a Blender, and when the path isn't Blender or is in a folder where chats change files.",
    runsIn: "core",
    input: z.object({ path: z.string().trim().min(1).max(4096) }),
    output: z.object({ path: z.string(), version: z.string() }),
  }),
  "chat.send": command({
    description:
      'Send a message to an agent chat, with the comments in the queue of the asset on screen, which become a round, and what the person looks at. A message about another model than the one before adds a model line first. A chat id no chat has yet starts a new chat with this message. While a turn runs, "now" steers it and "queue" waits for it to end; a message about a model in another folder than the running turn waits too, since a turn works in one folder. A message needs text or queued comments. A message that starts a turn shows at once and the command answers then; if it then fails to reach the agent, it stays in the chat with why until chat.resume or chat.unqueue names its item id. A message whose item id the chat already has is not sent again.',
    runsIn: "core",
    internal: true,
    input: z.object({
      ...chatRef,
      /** The asset on screen as the person sends, whose comments go with the message; null when no model is on screen. */
      assetId: assetIdSchema.nullable(),
      text: z.string().max(100_000),
      when: z.enum(["now", "queue"]).default("now"),
      /** The id the message takes in the chat, so a window can show it before the core does. */
      itemId: chatMessageIdSchema.optional(),
      comparison: comparisonStartSchema.optional(),
    }),
    output: z.object({ delivered: z.enum(["turn", "steer", "queue"]) }),
  }),
  "chat.stop": command({
    description: "Stop the chat's running turn. Queued messages wait until chat.resume or the next send.",
    runsIn: "core",
    internal: true,
    input: z.object(chatRef),
    output: z.void(),
  }),
  "chat.resume": command({
    description:
      "Start the chat's queued messages after a stop. With an item id, send that message, which failed to send, again first.",
    runsIn: "core",
    internal: true,
    input: z.object({ ...chatRef, itemId: chatMessageIdSchema.optional() }),
    output: z.void(),
  }),
  "chat.unqueue": command({
    description: "Take a message out of the chat's queue, to delete it or to edit it in the composer.",
    runsIn: "core",
    internal: true,
    input: z.object({ ...chatRef, id: z.string().min(1) }),
    output: z.object({ queued: chatQueuedSchema.nullable() }),
  }),
  "chat.answer": command({
    description: "Answer a request the agent made in the chat: allow or decline a step, or answer its questions.",
    runsIn: "core",
    internal: true,
    input: z.object({ ...chatRef, itemId: z.string().min(1), answer: chatAnswerSchema }),
    output: z.void(),
  }),
  "chat.rename": command({
    description: "Name a chat, in place of the name the agent gave it.",
    runsIn: "core",
    internal: true,
    input: z.object({ ...chatRef, title: z.string().trim().min(1).max(80) }),
    output: z.void(),
  }),
  "chat.delete": command({
    description:
      "Take a chat out of the list of chats; a running turn stops. chat.restore brings it back, as Undo does.",
    runsIn: "core",
    internal: true,
    input: z.object(chatRef),
    output: z.void(),
  }),
  "chat.restore": command({
    description: "Bring back a chat chat.delete took out of the list.",
    runsIn: "core",
    internal: true,
    input: z.object(chatRef),
    output: z.void(),
  }),
  "chat.seen": command({
    description: "A window shows the chat to the person, so the list no longer marks it unread.",
    runsIn: "core",
    internal: true,
    input: z.object(chatRef),
    output: z.void(),
  }),
  "composition.addFile": command({
    description:
      "Load another file into the asset's view and save it in the asset's composition file, composition.json in the asset's review folder, which is created on the first edit. An animation file's clips bind to the model's bones by name. An attached file, or one node of it, follows a bone of the model. A set file stays in place, and its bones merge into the model's bones of the same name, so a skinned mesh binds to the rig. Without a role the core reads the file: clips make an animation file when the file has no meshes, or when most bones they key are the model's bones by name and its meshes copy the model's, so that each mesh it shows is a copy of one of the model's, or it holds a copy of each mesh the model shows and its other meshes are rigid. Other files with meshes are set files. composition.fileRoles tells the role before adding. Adding a file again with the same node replaces its entry. Undo with review.undo.",
    runsIn: "core",
    input: z
      .object({
        ...assetRef,
        file: compositionMemberSchema,
        role: memberRoleSchema.optional(),
        /** A node's name or path in the file, for "attach" and "set". Without it the whole file comes along. */
        node: z.string().min(1).optional(),
        /** The model's bone that an "attach" file follows. */
        bone: z.string().min(1).optional(),
      })
      .refine((input) => (input.role === "attach") === (input.bone !== undefined), {
        message: 'An "attach" file needs a bone, and only it takes one.',
        path: ["bone"],
      })
      .refine((input) => (input.role ?? "animation") !== "animation" || input.node === undefined, {
        message: "An animation file, or a file without a role, takes no node.",
        path: ["node"],
      }),
    output: compositionOutput.extend({ role: memberRoleSchema }),
  }),
  "composition.removeFile": command({
    description:
      'Remove a file from the asset\'s view and from its composition file. Files named "<model>@<clip>.fbx" or "<model>@<clip>.blend" beside the model join by their name and cannot be removed this way. Undo with review.undo.',
    runsIn: "core",
    input: z.object({ ...assetRef, file: compositionMemberSchema }),
    output: compositionOutput,
  }),
  "composition.attachFile": command({
    description:
      "Attach a file of the asset's composition to a bone of the model, or detach it with a null bone, which leaves it in place as a set piece. Without nodes every attached entry of the file moves; with nodes only the entries for those nodes, all in one edit. Saves the change in the composition file. Undo with review.undo.",
    runsIn: "core",
    input: z.object({
      ...assetRef,
      file: compositionMemberSchema,
      /** Names or paths of nodes in the file, each naming one of the file's entries. */
      nodes: z.array(z.string().min(1)).min(1).optional(),
      /** A bone's name or path in the model, or null for a set piece. */
      bone: z.string().min(1).nullable(),
    }),
    output: compositionOutput,
  }),
  "material.setTexture": command({
    description:
      "Show a texture in a material slot of the asset, in place of what the model's file says, and save it in the composition file. A null file removes the override. scene.materials lists the slots. Undo with review.undo.",
    runsIn: "core",
    input: z.object({
      ...assetRef,
      /** The material's name in the file. */
      material: z.string().min(1),
      slot: textureSlotSchema,
      file: compositionMemberSchema.nullable(),
    }),
    output: compositionOutput,
  }),
  "settings.set": command({
    description:
      "Change app settings. Fields left out keep their values. Returns the settings now in effect. Agents are set up in the window.",
    runsIn: "core",
    input: settingsSchema.omit({ agents: true }).partial(),
    output: settingsSchema,
  }),
  "serve.stop": command({
    description:
      "Stops Arcue in the browser, the core arcue serve runs: it closes the command line's connections and its pages, lets the changes in flight finish saving, and exits. Only the command line may call it; the desktop app does not handle it.",
    runsIn: "core",
    input: z.object({}),
    output: z.void(),
  }),
  "review.undo": command({
    description:
      "Undo the asset's latest review edit, if there is one: a comment edit or a change to its composition file. A composition file that changed since the edit is not touched, and the call fails with conflict.",
    runsIn: "core",
    input: z.object(assetRef),
    output: z.object({ changed: z.boolean() }),
  }),
  "review.redo": command({
    description:
      "Redo the asset's latest undone review edit, if there is one. A composition file that changed since the undo is not touched, and the call fails with conflict.",
    runsIn: "core",
    input: z.object(assetRef),
    output: z.object({ changed: z.boolean() }),
  }),
  "review.relink": command({
    description:
      "Move an earlier review onto the asset after its file was renamed or moved: comments, rounds, screenshots and the composition file, with paths and ids rewritten when the model changed folders. from is the earlier model's absolute path, as review.candidates lists it. That file must be gone, and the asset may have no comments, rounds or dismissed warnings of its own yet.",
    runsIn: "core",
    input: z.object({ ...assetRef, from: z.string().min(1) }),
    output: z.void(),
  }),
  "view.reportState": command({
    description: "A window reports what it shows for an asset, so the core can restore the view after a crash.",
    runsIn: "core",
    internal: true,
    input: z.object({ ...assetRef, state: viewStateSchema }),
    output: z.void(),
  }),
  "view.reportSlow": command({
    description:
      "A window reports moments the person may have felt as slow: input whose result took long to show, and frames that took long to draw. The core writes them to its log.",
    runsIn: "core",
    internal: true,
    input: z.object({
      slow: z
        .array(
          z.object({
            kind: z.enum(["input", "frame"]),
            /** The input, such as "click", or "frame". */
            name: z.string().max(100),
            /** What the input reached, such as a button's label, or what ran during the frame. */
            target: z.string().max(300),
            ms: z.number().nonnegative(),
            /** When it began, in milliseconds since the Unix epoch. */
            at: z.number(),
            /** How the time split, such as the wait before handling the input. */
            detail: z.string().max(300),
          }),
        )
        .max(50),
    }),
    output: z.void(),
  }),
  "view.reportFocus": command({
    description:
      "A window reports that it gained focus. The core shows newly opened assets in the window focused last.",
    runsIn: "core",
    internal: true,
    input: z.object({}),
    output: z.void(),
  }),
  "view.showAsset": command({
    description:
      "Show an asset in a tab of this window, at a clip and frame if given. The core sends it to one window before announcing the asset.",
    runsIn: "view",
    internal: true,
    input: z.object({
      ...assetRef,
      /**
       * The asset's file, which the core sends so that a window can name a new tab before the asset is announced, and
       * put it in place of the tab that showed the file opening.
       */
      path: z.string().min(1).optional(),
      clip: clipNameSchema.optional(),
      frame: indexSchema.optional(),
    }),
    output: z.void(),
  }),
  "view.moveAsset": command({
    description:
      "Move an asset's tab from the window that shows it to the calling window, with its camera, clip and frame. Only within a view: an asset of another view, or of no view for a view's page, stays where it is.",
    runsIn: "core",
    internal: true,
    input: z.object({
      ...assetRef,
      /**
       * Leaves the tab where it is when another window shows the asset, or the asset belongs to another view, as a page
       * that reopens after a reload does, except that it takes back an asset another page of its view adopted in the
       * last 30 seconds (see `adopt`). Without it, an asset of another view fails with conflict.
       */
      unlessShown: z.boolean().optional(),
      /**
       * Shows an asset the core holds for the calling page's view, as a page that reconnects does with the other assets
       * of its view, and never one another window shows. For a while, a page of the view that reopens a saved tab of it
       * with `unlessShown` takes it back, since both pages may have lost their connection and this one came back first.
       */
      adopt: z.boolean().optional(),
      /**
       * The view the calling page kept for the tab, which an asset the core keeps no view for starts from, as one an
       * agent opened while no page of its view was open. The clip and frame that open asked for still win.
       */
      viewState: viewStateSchema.optional(),
    }),
    output: z.object({
      /**
       * The core held the asset for the calling page's view, as for an agent's open while no page of the view could show
       * it, and shows it now, at the clip and frame that open asked for.
       */
      held: z.boolean(),
      /**
       * With `held`, the place of that open among the opens the core held assets for, which grows with each, so the
       * asset with the greatest is the one an agent opened last.
       */
      heldOrder: z.number().int().positive().optional(),
    }),
  }),
  "view.releaseAsset": command({
    description:
      "Remove an asset's tab from this window without closing the asset, and return what the tab showed. The core sends it before moving the tab to another window. A window refuses with conflict while the tab's comment box has unsaved text.",
    runsIn: "view",
    internal: true,
    input: z.object(assetRef),
    output: viewStateSchema.nullable(),
  }),
  "view.setClip": command({
    description: "Show a clip by its name in the file, or the rest pose when clip is null.",
    runsIn: "view",
    input: z.object({ ...assetRef, clip: clipNameSchema.nullable() }),
    output: z.void(),
  }),
  "view.setFrame": command({
    description: "Move the playhead to a frame of the current clip.",
    runsIn: "view",
    input: z.object({ ...assetRef, frame: indexSchema }),
    output: z.void(),
  }),
  "view.setPlaying": command({
    description: "Play or pause the current clip.",
    runsIn: "view",
    input: z.object({ ...assetRef, playing: z.boolean() }),
    output: z.void(),
  }),
  "view.setSpeed": command({
    description: "Set the playback speed, from 0.25 to 2.",
    runsIn: "view",
    input: z.object({ ...assetRef, speed: z.number().min(0.25).max(2) }),
    output: z.void(),
  }),
  "view.setLoop": command({
    description: "Loop playback at the end of the clip, or stop there.",
    runsIn: "view",
    input: z.object({ ...assetRef, loop: z.boolean() }),
    output: z.void(),
  }),
  "view.setRange": command({
    description: "Select a frame range of the current clip, or clear it. Playback loops inside the range.",
    runsIn: "view",
    input: z.object({ ...assetRef, range: frameRangeSchema.nullable() }),
    output: z.void(),
  }),
  "view.setCamera": command({
    description: "Move the camera, the focused pane's in a split view.",
    runsIn: "view",
    input: z.object({ ...assetRef, camera: cameraAnchorSchema, animate: z.boolean().default(true) }),
    output: z.void(),
  }),
  "view.setLayout": command({
    description:
      "Arrange the view's panes, each with its own camera: one, two side by side, two stacked, or four, where the top, front and right views sit beside a free camera. The clip, frame, parts and comments stay shared. Camera commands and screenshots use the focused pane: focused, counted left to right and then down, or else the free one.",
    runsIn: "view",
    input: z.object({ ...assetRef, layout: viewLayoutSchema, focused: indexSchema.optional() }),
    output: z.void(),
  }),
  "view.split": command({
    description: `Split a pane in two, the focused one unless pane is given. The new pane, right of it or below it, looks from a side no other pane shows, orthographic, and takes the focus. A view has at most ${MAX_PANES} panes.`,
    runsIn: "view",
    input: z.object({ ...assetRef, direction: z.enum(["right", "down"]), pane: indexSchema.optional() }),
    output: z.void(),
  }),
  "view.closePane": command({
    description:
      "Close a pane of a split view, the focused one unless pane is given. The pane beside it takes its place and the focus.",
    runsIn: "view",
    input: z.object({ ...assetRef, pane: indexSchema.optional() }),
    output: z.void(),
  }),
  "view.compare": command({
    description:
      "Show an earlier version of the model, one asset.list names in earlierVersions or changes.list shows, beside the version on screen: two panes side by side with one camera, clip and frame, the earlier on the left. heatmap tints where they differ at rest, as scene.diff measures; it starts on. A null version goes back to one view, as does any other layout.",
    runsIn: "view",
    input: z.object({ ...assetRef, version: versionIdSchema.nullable(), heatmap: z.boolean().optional() }),
    output: z.void(),
  }),
  "view.compareFrames": command({
    description:
      "Show the earlier version beside the specified current version at one frame and camera. Return two 800 × 500 lit PNGs without overlays. Fails if either version changes or the frame is unavailable.",
    runsIn: "view",
    input: comparedFrames.extend(assetRef),
    output: comparedFrames.extend({ before: bytesSchema, after: bytesSchema }),
  }),
  "view.setGhosts": command({
    description: `Show or hide ghosts: see-through poses of the clip at other frames, teal before the frame on screen and lilac after it. Fields left out keep their values. mode "around" draws before and after poses, step frames apart (null: about a tenth of a second), and hides them while the clip plays; "across" spreads poses evenly over the selected range, or the whole clip, and keeps them while it plays. Up to ${MAX_GHOSTS} on each side and ${MAX_GHOST_POSES} poses across.`,
    runsIn: "view",
    input: z.object({ ...assetRef, ...ghostViewSchema.partial().shape }),
    output: z.void(),
  }),
  "view.frame": command({
    description:
      "Fit the model in the view, or a comment's target when commentId is given, in the focused pane of a split view.",
    runsIn: "view",
    input: z.object({ ...assetRef, commentId: commentIdSchema.nullable().default(null) }),
    output: z.void(),
  }),
  "view.setDisplayMode": command({
    description: "Show the model lit, as clay or as wireframe.",
    runsIn: "view",
    input: z.object({ ...assetRef, mode: displayModeSchema }),
    output: z.void(),
  }),
  "view.setSkeleton": command({
    description: "Show or hide the skeleton overlay.",
    runsIn: "view",
    input: z.object({ ...assetRef, visible: z.boolean() }),
    output: z.void(),
  }),
  "view.setPartVisible": command({
    description:
      "Show or hide a part by its id from scene.parts. Collision helpers are hidden until shown; sockets draw no mesh. While a part is isolated, the other parts stay as they are on screen and the isolation ends.",
    runsIn: "view",
    input: z.object({ ...assetRef, part: partIdSchema, visible: z.boolean() }),
    output: z.void(),
  }),
  "view.isolatePart": command({
    description: "Show only one part, by its id from scene.parts, or every part again when part is null.",
    runsIn: "view",
    input: z.object({ ...assetRef, part: partIdSchema.nullable() }),
    output: z.void(),
  }),
  "view.setLod": command({
    description: "Show a LOD level. A part without that level shows its nearest lower one.",
    runsIn: "view",
    input: z.object({ ...assetRef, level: indexSchema }),
    output: z.void(),
  }),
  "view.setOutlineOpen": command({
    description:
      "Open or close the outline drawer, which lists the model's files, bones and parts. It shows only for models with parts or added files to list.",
    runsIn: "view",
    input: z.object({ ...assetRef, open: z.boolean() }),
    output: z.void(),
  }),
  "view.highlightSubject": command({
    description:
      "Tint what an import warning is about in the 3D view: a material's meshes, the meshes of the materials that use a texture, a node's meshes, or a file's meshes. Null clears the tint.",
    runsIn: "view",
    input: z.object({ ...assetRef, subject: warningSubjectSchema.nullable() }),
    output: z.void(),
  }),
  "view.selectComment": command({
    description:
      "Select a comment, jump to its time and restore its camera, in the focused pane of a split view, and the parts it showed, always showing the part that holds its target. Null clears the selection.",
    runsIn: "view",
    input: z.object({ ...assetRef, commentId: commentIdSchema.nullable() }),
    output: z.void(),
  }),
  "view.screenshot": command({
    description:
      "Render a PNG of the asset at a time and camera, by default the time on screen and the focused pane's camera. A range renders its start frame.",
    runsIn: "view",
    input: z.object({
      ...assetRef,
      width: z.int().min(16).max(4096).default(1280),
      height: z.int().min(16).max(4096).default(720),
      time: timeSelectionSchema.optional(),
      camera: cameraAnchorSchema.optional(),
      drawComments: z.boolean().default(false),
      /**
       * Ghosts to draw, as view.setGhosts sets them, over the view's own settings; null draws none. Left out, the
       * screenshot draws the ghosts the view shows.
       */
      ghosts: ghostSettingsSchema.partial().nullable().optional(),
      /**
       * Draws the model lit, with the parts a view shows by default and without the skeleton, whatever the view shows.
       */
      neutral: z.boolean().optional(),
      /** The version to render; while the view shows another, the command fails as not ready. */
      version: versionIdSchema.optional(),
    }),
    output: z.object({
      png: bytesSchema,
      /** The frames of the ghosts the screenshot shows; absent when it shows none. */
      ghosts: ghostFramesSchema.optional(),
    }),
  }),
} satisfies Record<string, CommandDefinition>;

export type Commands = typeof commands;
export type CommandName = keyof Commands;
/** What a caller passes; defaults are not applied yet. */
export type CommandInput<Name extends CommandName> = z.input<Commands[Name]["input"]>;
/** What a handler receives: the input after validation and defaults. */
export type CommandArgs<Name extends CommandName> = z.output<Commands[Name]["input"]>;
export type CommandOutput<Name extends CommandName> = z.output<Commands[Name]["output"]>;

export function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(commands, name);
}
