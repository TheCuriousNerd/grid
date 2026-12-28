# AI Dev: DEV inside Grid

AI Dev is a self-contained external add-on that gives Codex a visible presence,
a clean private conversation, and an explicit workspace handoff inside Grid.
DEV can also inspect the active space, move its avatar, create primitives,
transform or rename objects, and use interactions that already exist on an
object.

The whole feature lives in this removable folder:

- `addon.json` declares the client and on-demand server entries.
- `index.js` is the reloadable external module. It owns the conversation,
  Codex presence, and the narrowly allowlisted Grid action executor.
- `server/index.js` owns the loopback-only capability channel, paired-profile
  sessions, thread ownership, approval routing, and bounded event replay.
- `server/CodexAppServerAdapter.js` talks to `codex app-server --stdio`.
  OAuth tokens and raw app-server RPC never enter the renderer.
- `server/MockAgentAdapter.js` and `test/` are the add-on's deterministic test
  fixture and complete add-on-specific test surface.

The few core changes are provider-neutral module APIs: generic lazy server
add-ons, managed-window privacy, and permission-aware active-world actions.

## Use it

Start Grid normally. The server half remains dormant until the client module
makes its first trusted loopback connection.

```bash
npm run dev:full
# or Electron with repo-local data and live renderer HMR
DEV_LOCAL_DATA=true npm run electron
```

The current `npm run mvp` launcher starts Vite but selects Electron's static
`dist/` path; run `npm run build` first if using it. Use the command above when
testing source edits with HMR.

Install DEV once from Grid's console (backquote):

```text
mod install /modules/ai-dev/index.js
```

Open **Cyberdeck → Modules** and click the sparkles button on the **AI Dev**
row (tooltip: **Open AI Dev**). The row's right-click menu offers the same action.
AI Dev starts without a world object. In its **gear → Settings** view, enable **Show launcher
button** for a movable circular launcher, or click **Summon here** for a world
representation in the current space. Both controls also appear in **Cyberdeck → Settings → Module
Settings → AI Dev**. Entering another space never creates an avatar automatically,
even when a VRM is selected. Existing placements stay in their spaces and are
adopted when you return; **Dismiss here** removes only the current placement and
can be undone. Previous placements are preserved when upgrading from the old
global spawn setting. The module row also offers **Summon avatar here**.
Visitors can right-click a capsule or VRM to see its AI Dev origin, owner, and
**About this avatar**, without installing AI Dev. Private conversations and
workspaces remain owner-only. The launcher supports dragging, corner
snapping, grouping and hiding. Restore it through AI Dev settings or
**Cyberdeck → Settings → UI → Buttons**.
Right-click your spawned avatar and choose **Open DEV window**. The console command `ai_dev` remains a keyboard-friendly
shortcut; other forms are `ai_dev sandbox`, `ai_dev repo`, and `ai_dev status`.

On first use, select **Authorize profile** in the Codex window. If Codex is not
already signed in, use **Sign in** and finish the returned ChatGPT OAuth flow.
Then type normally. Enter sends; Shift+Enter adds a line. Transport events such
as turn start/completion are not shown as messages. Commands and file activity
stay in an optional collapsed Activity row.

Conversations appear as scrollable tabs above the chat. Tabs use the first
message as their title and show a working indicator for active turns. Use
**+** to start another thread, or a tab's **×** to delete its saved messages
after confirmation. Active threads must be stopped before deletion. Left/Right
and Home/End navigate the tabs from the keyboard. Mouse wheels and trackpads
scroll across overflowing tabs.

Right-click a conversation tab (or press Shift+F10 while it is focused) to
**Copy conversation**, **Download Markdown**, or **Download JSON**. Exports
include all retained messages and Activity, even messages hidden behind
**Load earlier messages**. Attachment names are included; attached file contents
are not. Exports mark trimmed history and responses still in progress. JSON
contains the structured transcript, not raw provider events. These actions also
work on background tabs and on retained conversations while disconnected.
Markdown exports keep each message's original text in a fenced block, so
unfinished Markdown or HTML cannot swallow later speaker headings.

The composer starts at one line and grows with your message up to six lines.
AI Dev 0.19.2 keeps it available while a response is running. Choose **Steer now**
to send input to the active Codex turn, or **Queue next** to start a follow-up
after that response completes. The Send and Stop buttons remain separate.
Pending messages appear above the composer; remove a queued message with ×.
Attachments work with either choice and are checked again before delivery.
Up to eight messages may be pending in one conversation. Steering keeps the
current turn's model, limits and world-action budget; queued turns use the
conversation's settings when they begin.

Stop cancels pending messages as well as the response. Disconnect, profile
change, delegation revocation, shutdown or a failed/interrupted response also
cancel pending work. Their text and delivery status remain in history, but
queued work never automatically resumes after a host restart. A failed steer
is reported without retrying it as a new turn. This requires the updated client
and server; existing conversations can use it without starting a new chat.

The header shows the current thread's **model**, **reasoning**, and **Fast**
setting beside the **gear** button. These choices are saved with each conversation
and restored when switching tabs or reopening Grid. Changes during a response
apply to the next message. Reasoning choices follow the selected model; Fast is
enabled only for models that advertise a priority tier. Its tooltip includes the
provider's speed/usage description. Turning Fast off explicitly requests standard
speed. These controls require the updated AI Dev server as well as its client.

Settings fills the window with sections for **Identity & presence**, **Appearance &
animation**, **Workspace & limits**, and **Codex connection**. Use Chat or Workspace
to leave settings; the gear also returns to Chat.

The window and avatar label default to **AI Dev**. Set **Identity & presence → Bot name**
to use a custom profile-wide name, or save an empty name to restore the default.
The name survives module and application reloads and applies to either the capsule
or a selected VRM. Each profile owns its bot and settings. Multiple users can show
their own capsules or VRMs in the same space; each bot keeps its owner's name,
appearance, animation, and private launcher. Spawning respects the active space's
create permission, including when visiting another user's layer. Changing your
settings or disabling AI Dev only changes your own bot. **Summon here** places
your avatar in the active space; entering another space never creates one
automatically. **Dismiss here** removes only the current placement through the
normal undoable world-edit path, keeping your chosen appearance for later.
Leaving a space keeps your bot in that space's saved content, including its
position, rotation, scale, and VRM appearance. Returning reuses your existing
bot instead of spawning another near the camera. Each space keeps its own
placement, and other people's bots remain independent when anyone arrives or
leaves. A bot left in another space is saved content; it does not run a separate
AI Dev session there.
Existing saved placements are retained when upgrading. Visitors can right-click
either a capsule or VRM and choose **About this avatar** to see its owner and
AI Dev origin, even without AI Dev installed themselves. The avatar does not
grant access to its owner's private conversations or workspace.
Disabling AI Dev or uninstalling it also removes your
agents from unloaded personal layers. Other profiles' agents and named world
saves are preserved.
**Name placement** chooses above (the default), below, or hidden; **Gap from avatar**
adjusts spacing from 0 to 2 meters. It applies to capsules and VRMs and survives
reloads, appearance changes, and working/idle transitions. Player avatars have
the same controls in **Cyberdeck → Avatar**; those preferences are
included in profile backups and shared with peers through presence.

Codex can delegate independent work to native sub-agents and coordinate their
results. A conversation with children gains a **Sub-agents** view; conversations
without children keep that tab hidden. Each child has a selectable tab with its
status, task when available, model, messages, and activity. Nested agents stay under the original
conversation. Completed tabs remain available for review. **Stop agent** interrupts
that child and its descendants; the main chat's Stop interrupts the conversation's
active agent tree. Approvals still appear in Grid and identify the requesting agent.
Sub-agents inherit the parent's sandbox and owning Grid window, share its world-action
budget, and stop on delegation revocation or disconnection. Grid retains up to 24
children per conversation; Codex is configured for up to six concurrent agents.
This requires the updated server, not just a client module reload.

Drop files from the space, Inventory, or your computer anywhere on the DEV
window, or use **+ (Attach files)** beside the composer for computer files. Grid reads
internal drops with copy semantics, so the source entity or Inventory item
stays in place, then copies each bounded attachment into the paired profile's
private AI Dev workspace. Source/doc files are passed to Codex as workspace
mentions and images use the app-server's local-image input; raw local paths
never enter the renderer or shared world state.

Examples of things you can ask:

- “Look around this space and tell me what you see.”
- “Move over beside the blue cube.”
- “Create a small green sphere in front of you and call it Beacon.”
- “Move Beacon two meters up and make it twice as large.”
- “Use the interaction on the control panel.”
- “Build and test a self-contained Grid module for a clock.”

DEV receives only a sanitized active-space view. It cannot use this bridge to
run arbitrary renderer code, read private window contents, inspect inactive
layers, access file bytes, or call arbitrary Grid methods.

## Conversation archive, access and tool upgrades (0.19.4)

**Archive** sits at the right of the Chat/Workspace tabs. A conversation tab's × now archives an idle chat; Archive lets you search its saved messages, read them, and restore it. Existing history is retained. Permanent deletion remains a separate conversation-menu action with confirmation. Archived roots do not consume the six active-chat slots; the total saved-thread bound still applies.

In 0.19.15, archived transcripts load from Grid history even if the provider is offline or its rollout is missing. Restore does not start work. On the next explicit send, Grid resumes the provider or creates a replacement with bounded saved context while preserving the chat ID and full local transcript. Failed recovery keeps the history for retry. The pending-recovery state survives restarting after Restore, so a restored chat stays readable offline until the next explicit send.

In 0.19.5, **Read messages** opens the same formatted transcript as Chat, with paged earlier messages, expandable activity/reasoning, native text selection, **Copy conversation**, and Markdown/JSON download options. It stays read-only until restored and does not change the active chat or its draft. If saved sub-agent conversations are present, the reader can switch between them and the root conversation. Archive uses the same square lower tab corners as the other views.

In 0.19.6, each user/assistant message and fenced code block has a **Copy** button in both Chat and Archive. Message copy preserves its original Markdown; code copy includes only the code, without fences or the language label. Buttons briefly show **Copied** or **Copy failed**, with a notification on clipboard failure.

In 0.19.7, message copy uses a small icon revealed on message hover or keyboard focus. Touch screens keep it visible. Successful copy briefly shows a checkmark; code-block copy buttons retain their text labels.

In 0.19.8, code blocks use the same small icon and checkmark feedback, revealed on code-block hover or keyboard focus and kept visible on touch screens.

In 0.19.9, code-block copy icons stay visible all the time. Message copy icons still appear on hover or keyboard focus (and stay visible on touch screens).

In 0.19.10, message copy icons sit below the message text and attachments, retaining their hover/focus behavior. Code-block icons remain in their headers.

In 0.19.13, delivered user messages in personal chats have an **Edit message** pencil beside Copy, including in Archive. The inline editor supports files, large-text pastes, Cancel, and **Save & resend** (Cmd/Ctrl+Enter). Normal composer drafts stay untouched. Resend keeps the same chat ID and title and saves a new version. Always-visible arrows and a version counter below each edited message switch between its original/edited text and the replies and follow-ups belonging to that version. Nested edits retain their own paths; each version remembers its most recently selected continuation. Versions persist across restarts and are available in Archive. Switching an archived chat's versions keeps it archived; editing and resending restores that same chat. World/workspace changes remain; files must be reattached for new input. Versions are retained for edits made with this update onward; content replaced by earlier versions of AI Dev cannot be recovered. Each chat permits 32 saved paths and 32 MiB of version snapshots; another edit fails explicitly at capacity instead of discarding old versions. Busy chats/agents and pending input must finish or stop before switching. Failed sends retain the editor, attachments, and original version. Inactive provider sessions are retained privately and deleted with the chat. The updated server is required; older hosts hide version arrows.

Archived chats also have a visible **Delete…** option beside Read/Restore and in the transcript header. It opens the existing permanent-delete confirmation; Restore remains a separate reversible action.

Settings → **Conversation access** has an off-by-default switch allowing agents to list/search/read this profile's personal AI Dev chats and archive/restore idle ones. This includes archived chats. The server enforces the switch on every `grid_conversations` call; agents cannot change it or delete chats. Other profiles and delegated Codex tasks never gain access. Disabling the setting immediately refuses further cross-chat calls. Search returns bounded excerpts; read follows `nextOffset` for 16,000-character pages and reports retained-history truncation.

**Upgrade tools** appears on old personal conversations. The installed Codex protocol cannot replace their dynamic tools in place. Upgrade creates a continuation with current tools, the full retained visible transcript, and the same model/workspace settings; the original stays in Archive. It passes a bounded recent-message context to the provider and grants the continuation read access to its own predecessor through `grid_conversations` even when cross-chat access is disabled. It preserves stored messages, rather than copying raw commands, private provider payloads or former approvals into a live turn. No task starts automatically. Busy conversations/agents and pending input must finish or stop first; failed upgrades retain the original and clean up the unused provider thread. Historical messages are context, not proof of current scene state.

Pastes of 8,000 characters or more become UTF-8 text-file attachments, retaining surrounding draft text. Sending a draft beyond the 65,536-character inline limit also converts it to a file. File-count and size limits still apply; failed uploads retain every pasted character. Limit errors show actual size, allowed size and excess in characters, files or bytes. Attachments use the same upload/reservation/steering/queue path as ordinary files.

Activity appears from turn start, including while the provider has not yet reported tool steps. Provider-supplied reasoning summaries stream into a separate **Reasoning summary** disclosure; completed summaries replace their streamed fragments. Expansion survives updates and tab switches. Raw reasoning content and encrypted provider fields are not exposed; some turns supply no reasoning summary. Both sections remain in the saved transcript.

## VRM avatar

When spawning is enabled, DEV uses the capsule by default. No avatar model, textures, or authoring outputs
are bundled; choosing a VRM is optional and belongs to the current profile.

Open **Options → DEV avatar → Choose VRM…** to give DEV a local VRM 0.x or
1.0 model. Self-contained files up to 64 MiB are supported. The file is checked
and parsed before the existing appearance is replaced; invalid files leave the
current avatar in place. **Use capsule** restores the default appearance.
Grid's configured model preview size and vertex limits also apply.

The selection belongs to the current profile and survives module reload and
disable/enable. A copy in Inventory retains the bytes while AI Dev is unloaded;
choosing the capsule leaves that reusable file in Inventory. Its bytes use
Grid's content-addressed blob storage. The existing
DEV object, position, owner-only launcher, and movement tools are retained. A
standard Model component provides rendering, humanoid constraints, spring bones,
asset retention/transfer, and cleanup. New cores support its optional **VRM pose
→ Relaxed arms** setting. DEV uses a subtle breathing, blinking and head-motion
idle, switches to a thinking animation during work, and displays
**Codex · Working**. **Wave** plays a brief greeting before returning to the
current state. These are ordinary **Model Animation** clips, so its clip,
speed, pause and playback controls also work. Existing authored clips are kept.
**Settings → Appearance & animation → Animation** lists the model's clips and
all imported animations in your profile's Avatar Emotes library. VRMA, FBX
(including Mixamo **Without Skin**) and BVH files need to be imported only once.
**Manage animations…** opens that shared library; imports and renames update the
AI Dev picker immediately. No separate upload or avatar-specific copy is needed.
Choose a clip and press **Preview** to loop it from the beginning. **Automatic**
returns to idle/thinking/walking. An imported selection attaches its file reference
to the avatar's Model Animation component and retargets motion to that VRM;
Automatic removes the reference. Only the selected file is made available with
the shared avatar, using ordinary asset transfer and synchronized playback.
The player's own avatar and playback are unaffected. Imported clips use their
full-body motion at normal speed in this looping preview; player-only emote
parameters remain independent.
In chat, ask your agent to play a named emote or choose a suitable animation.
The `grid_avatar_animations` tool lists the same live library and model clips,
plays a returned `animationId` once by default, and resumes Automatic when the
clip finishes. An explicit `loop: true` repeats it; `action: "stop"` returns to
Automatic immediately. This works for imported FBX, BVH and VRMA animations as
well as built-in gestures. Playback uses only your already-summoned VRM avatar
in the active space and ordinary modify permissions. Library discovery is a
bounded read; play and stop each consume one world action. The tool cannot
import arbitrary files, summon an avatar or change the player's avatar.
New conversations receive toolset 7. Existing conversations offer **Upgrade
tools**, which preserves the original chat in Archive and creates a continuation
with the new tool. The updated core must be running for one-shot completion.
With **Stand on ground** enabled, Automatic uses the player's locomotion
controller, speed-matched cadence, transitions and foot-planting IK. Actual
movement drives its stride, so a blocked avatar stops stepping. Avatar scale,
the user's locomotion smoothing and foot-planting preference apply to this
controller too. Selected emotes replace automatic locomotion while keeping
ground-contact IK active, so a nod or bow cannot drag the feet through the
floor. Automatic restores locomotion afterward. OSC tracking continues to
drive only the user.
The standing idle uses relaxed shoulders, soft elbows, an asymmetric stance,
and a slightly bent resting knee.
Wave, Thinking, Nod, Shake head, Bow and Cheer use the same built-in poses as
player emotes. Wave keeps a bent elbow and forward-facing palm; Thinking fits
the index finger just in front of the chin. Bow keeps hands alongside the torso.
The Animation list includes all six gestures. The default clip parameters apply
to AI Dev; the player's per-emote edits and facial blend stay with that player.
This is avatar presentation, without webcam tracking or lip sync.

DEV uses the model's bounding box for selection to avoid expensive animated
triangle hit-tests. VRM loading also removes unused vertices and combines
compatible skeletons; avatars without authored animation clips have their
expression morphs combined. The original VRM file remains unchanged.

An avatar is visible content in any shared space where DEV appears; private
conversations remain private. The VRM is not bundled with the add-on.

## Conversation options

New replies follow the bottom while you are reading the latest messages.
Scrolling up pauses following and reveals **Jump to bottom**. Each thread keeps
its reading position while you switch conversations. **Load earlier messages**
reveals more retained history without moving the message you are reading.

The main surface is intentionally just the thread. **Options** contains the
less-frequent controls:

- **Workspace** selects the isolated sandbox or the Grid repository.
- **Model** and **Reasoning** choose supported Codex settings.
- **Safety limits** controls approval wait time, optional turn time, world
  actions per turn, files per turn, and per-file size. Values are profile-local
  preferences and remain bounded by server hard ceilings. World actions default
  to 40 per turn and can be set from 1 to 10,000; click **Save limits** to apply
  the value and retain it across reconnects and module reloads.
- **Close current thread** deletes that saved AI Dev Codex thread.

Approval requests now open a blocking card over the DEV conversation and also
remain in the transcript. **Review later** dismisses only the popup; the request
stays visible until it is answered or expires.

## External MCP clients and Codex delegation

AI Dev can act as a delegated agent for Codex on the same computer. In the DEV
window, open **Options**, select **Enable MCP connection**, and copy the setup
command. Run that command in the indicated shell (PowerShell on Windows, a
POSIX shell on macOS/Linux) with `codex` and `node` available, then
reconnect the MCP server in Codex (or restart Codex). The command registers the
`grid-dev` stdio MCP companion using a private connection file; enabling the
feature does not change your Codex configuration automatically.

You can connect any local MCP client without running `codex mcp add`. With
**MCP connection** enabled, choose **MCP client JSON** (the default) and copy
the `mcpServers` entry into your client's MCP settings. Clients with a form can
use `command` and `args` from that entry. Alternatively, choose **Direct Node
command** for the stdio launch command. Your MCP client starts the Node
companion and exchanges MCP messages over stdin/stdout; running it in an
ordinary terminal alone does not connect a client. Both options require Node
on the computer running Grid. The connection file stays private and access
ends when the MCP connection is disabled or its owning Grid window disconnects.
Inspection and direct world actions do not start a provider or require Codex
CLI. Direct edits require the separate grant described below; delegated
conversations inside AI Dev still require Codex CLI.

Codex receives task tools: `grid_dev_status`, `grid_dev_delegate`,
`grid_dev_read`, `grid_dev_follow_up`, and `grid_dev_interrupt`. For example,
ask Codex to delegate arranging objects in your active Grid space to DEV.
Tasks appear as **Codex task** conversations in Grid. Codex reads progress with
cursors and bounded waits, can send follow-ups, and can interrupt a running turn.
Submission IDs make retries safe within the current connection.

Three direct inspection tools work without starting a delegated conversation:

- `grid_dev_context` reads sanitized active-world objects with per-object edit
  permissions, up to 25 active selection IDs, the camera pose, and module summaries.
  Object filters/cursors follow `grid_observe_space`; `moduleAfter` independently
  pages the module list. Selection can include objects outside the object page;
  inspect their exact IDs to read them.
- `grid_dev_screenshot` returns a JPEG image of the current 3D camera view, at
  most 1280 × 720 with the original aspect ratio. It uses Grid's scene capture
  API, excludes DOM panels, browser guests, and desktop UI, and cannot verify
  their layouts. Immersive XR capture is unavailable.
- `grid_dev_diagnostics` returns module states, rendering counters, connection
  health and latency, and bounded module failure messages recorded since AI Dev
  loaded. It excludes raw console logs, command output, addresses, and peer
  identities. `afterSequence` pages the last 64 failures, 25 at a time; `since`
  changes on module reload, when callers should reset their cursor.

These tools share the explicit delegation grant and are routed only to the
Grid window that enabled it. Reload, profile changes, or disconnect cancel
pending inspections. Diagnostics are observations, not a guarantee that a module
works; use the context and image to verify its effects.

### Direct world actions (separate default-off grant)

The connection/inspection grant does **not** grant direct edit authority. In the
same owning DEV window, first choose the grant mode (default **Short**, 40
attempts; explicit **Long session**, 10,000 attempts), then click **Enable direct
world actions**. Both modes expire after eight hours. Switching mode while
enabled revokes access immediately and requires another explicit enable click;
it never upgrades or renews an existing grant. The selected mode is session-only;
enabled authority is never persisted. These are provider-neutral MCP grants,
not Codex turn limits or a host workshop's separate object-count guard.
`grid_dev_world_action` then accepts one bounded action, without creating a
conversation, starting an adapter, or invoking Codex:

| `action` | `arguments` |
|---|---|
| `spawn` | `primitive`, explicit `position`; optional `name`, `color`, `rotation`, `scale`, `torusRadius`, `torusTube` |
| `move` | `entityId`, `position` (moves an object, not the user or avatar controller) |
| `transform` | `entityId`, at least one of `position`, `rotation`, `scale` |
| `rename` | `entityId`, `name` |
| `interact` / `remove` | `entityId` only |

Primitives are cube, sphere, pyramid, cylinder, plane, capsule, and torus. Vectors are exact
`{x,y,z}` finite numbers: position ±10000, rotation ±1000 radians, scale
0.001–50. Names are nonblank, at most 120 characters; colors are `#rrggbb`.
Unknown fields, actions, nested vector fields, and invalid arguments are rejected.
The single tool advertises a top-level object with shared `properties`/`required`
and action-discriminated `oneOf` branches; each branch has a strict argument
schema. Clients must preserve `oneOf`, `const`, and nested `anyOf` constraints
(JSON Schema Draft 2020-12). The top-level object is compatible with OpenAI-style
tool envelopes, but this is not a claim of compatibility with every provider's
restricted strict-output schema subset. Clients that cannot represent these
constraints must adapt the schema (for example, expose per-action tools) rather
than flattening the alternatives into independent action/argument choices.
Runtime validation remains authoritative; the companion needs no schema library.

MCP `notifications/cancelled` targets the incoming tool-call JSON-RPC ID, not the
world action's replay `requestId` or an outgoing approval-form ID. Cancellation,
stdin EOF, stream close, or input error aborts outstanding companion HTTP calls
and pending direct preparation. Native commit boundaries still apply: cancellation
does not undo an action that already committed. Keep companion stdin open until
responses arrive; after cancellation or a lost response, inspect before acting
again. Cancelling a read dismisses its native approval form without approving or
declining the underlying Grid request; it remains available in Grid.

1. Call `grid_dev_context` immediately before **each** action. Its
   `worldActionContext` is null unless this window has the separate grant.
2. Pass that response's `worldActionContext.contextToken`, a fresh `requestId`,
   `action`, and `arguments` to `grid_dev_world_action`. For example:

   ```json
   {"action":"rename","arguments":{"entityId":"<inspected-id>","name":"Marker"},"contextToken":"<latest-context-token>","requestId":"rename-marker-1"}
   ```

3. Read the result/summary and `remainingActions`, then inspect the exact object
   again (and optionally capture the scene) to verify the effect.

Tokens are single-use, expire after 30 seconds, and bind to the current paired
window, profile, grant, and active-layer context. New context inspections replace
the prior token. Direct submissions have a 10-second execution deadline and no
queue; concurrent actions and request-ID replays are rejected. Each dispatched
attempt, including a native permission denial, consumes one of the selected
mode's 40 or 10,000 attempts per explicit grant. Server and renderer independently
enforce the fixed mode, budget, and expiry. Re-enabling an already-enabled grant
does not replenish or extend it. There is no automatic renewal.
Disable/re-enable manually to authorize another budget; repeated endpoint-lifetime
replay IDs remain blocked and the endpoint has a 100,000 lifetime submission cap
(separate from each grant's attempt budget). Native status reports
`worldActionMode`, `worldActionLimit`, `worldActionExpiresAt`, and
`remainingWorldActions`. Context reports `mode`, `limit`, `remaining`, and
`grantExpiresAt`; its separate `expiresAt` still means the 30-second context TTL.
New grants require a single-use enable intent from the owning renderer UI. The
renderer binds adoption to that intent's exact mode, connection and layer, then
pins the returned grant contract; status broadcasts cannot silently replace,
upgrade, or extend it. MCP/agent tools cannot enable, change mode, or renew grants.

**Disable direct world actions** revokes locally before awaiting the server.
Disconnect, profile change, context/layer change, relevant core-module reload,
or AI Dev unload/reload invalidates pending authority. Unlike the separate core
image testing handoff, direct edit grants are **never** retained across reload.
There is no tool for granting or approving this authority. All local MCP clients
using this private connection share the grant and budget.

Actions reuse native `core.ui` permission/authority, persistence/sync and undo
paths and the existing exclusive world-mutation lease. Spawn uses guarded graph
placement (one primitive, one undo) with cancellation/rollback. Other edits use
the same active-entity executors as DEV. Native interactions wait for completion;
their native side effects may not be undoable or cancellable once dispatched.
Revocation cannot undo an already-committed action. A timeout or lost result is
not evidence of no effect: inspect before further work, never blindly replay.
No arbitrary JavaScript, component editing, files/bytes, private DOM, repository
access, user-avatar control, background-layer targets, or permission escalation is added. Existing
Codex task delegation, approvals and inspection behavior remain unchanged.

Both the updated add-on server and renderer, and the newly copied standalone
MCP companion, are required. Updating source or reloading only the renderer
does not update a running packaged app/server. After an authorized deployment,
restart/reload the add-on server and renderer, re-enable the MCP connection,
reconnect the client so it discovers the new tool, then grant direct actions in
the owning window. Never copy or disclose the private connection-file contents.

Approvals appear in Grid and, when Codex reads the task, through the client's
native MCP elicitation UI. **Answer in either client; the first answer wins.**
Answering in Grid cancels the outstanding native prompt, and answering in Codex
resolves the Grid card. Dismissing the native form leaves the request available
in Grid. Ordinary clarification questions work in both clients too; sensitive
questions and clients without elicitation support use Grid. Existing approval
timeouts and sandbox limits still apply. There is no agent-callable approval
tool: choices come from the client's user-facing form.

Delegated tasks use the profile's private sandbox and the exact Grid window
that enabled delegation. The connector cannot read personal AI Dev conversations
or choose repository mode. Grid must remain open and connected. **Disconnect
MCP connection**, profile changes, module unload/reload, or losing that Grid
connection revoke access and stop its active delegated turns. Saved conversations
remain available. Enable delegation again to reconnect using the same profile's
setup. AI Dev disables its own `grid-dev` connector to prevent recursive
self-delegation.

The bridge listens only on an ephemeral loopback port and rejects browser
Origins. Its token is kept in a file private to the OS user, outside shared world
data. The standalone companion is copied out of Grid's package so external Node
can run it in packaged installations as well as source checkouts.

## Durable conversations and reset

AI Dev starts non-ephemeral Codex threads and stores a bounded per-profile
thread index and transcript replay under `.addons/ai-dev/threads.json`. On a
Grid/server restart it resumes each thread by Codex thread id with the same
restricted permission profile and current workspace roots. Reloading,
unloading, uninstalling, or reinstalling `ext.ai-dev` does not delete this
state or the profile's private workspace.

Conversation retention is separate from the short raw event log used by MCP
progress cursors. Adjacent streamed text chunks are combined before storage;
each thread retains up to 5,000 records or 8 MiB. If that limit is reached, the
chat explicitly marks the omitted earlier history. Text discarded by an older
build's 500-event limit cannot be recovered from that local replay file.
The browser regression at `/test/fixtures/ai-dev-chat.html` (Vite) exercises
streaming, paging, message identity, and scroll restoration with synthetic data.

To return AI Dev to factory settings for the active Grid profile, open
Cyberdeck → Modules, right-click `ext.ai-dev`, and choose **Clear related
data**. After confirmation, Grid deletes that profile's saved Codex threads,
private AI Dev workspace, pending attachments, pairing authorization,
capability session, and saved safety limits while keeping the module installed.
Other Grid profiles and other modules are not affected.

## Workspace review and files

The top-level **Chat** and **Workspace** tabs keep development output separate
from the conversation. Workspace lists the bounded files in the paired
profile's private sandbox in an IDE-style file list. Search matches names,
paths, types, and workspace categories; sort controls cover name, modified
date, size, and type. Rows show the containing path, file type, modified date,
size, category, and local cache state. Selecting a file loads a preview and
caches its exact bytes locally; binary files remain downloadable and placeable
even when they do not have a text preview.

Right-click a row (or use its actions button) to preview, review JavaScript
module source, download, place the file in the space, copy its relative
workspace path, delete it, or reset the whole workspace. The keyboard
context-menu key and Shift+F10 expose the same actions.

Each selected bounded file can be:

- downloaded with its workspace filename;
- placed in front of the camera as a normal `core:file` entity through
  `core.files`, with undo and redo;
- dragged into the space after its preview has finished loading;
- deleted from the sandbox with **Delete**, after a confirmation.

JavaScript modules use a deliberately explicit execution sequence:

1. **Review** freezes the selected source and reads its exported non-core
   manifest id.
2. **Syntax test** parses that exact source without evaluating it and rejects a
   workspace file that changed after review.
3. **Load for session** executes the verified hash until Grid closes, or
   **Load & install** persists the exact reviewed source and integrity pin.

Nothing in the file list, preview, download, or drag path evaluates JavaScript.
Both load actions also retain an inert, content-addressed copy of the reviewed
source. A module chip placed from Cyberdeck can expose that copy as a readable
file, and installed/session modules can export it without re-evaluating code.
The same Workspace review surface opens when a world module chip emits the
provider-neutral `module-artifact:review-requested` action.

The sandbox is the default. Each paired profile gets a stable server-owned
directory under:

```text
.addons/ai-dev/workspaces/<profile-key-hash>/
├── AGENTS.md
├── README.md
├── module.js
└── references/
    ├── API_QUICK_REFERENCE.md
    ├── NATIVE_AUTHORING.md
    ├── hello-grid.js
    ├── MODULE_SYSTEM.md
    └── HOT_RELOAD.md
```

The bundled defaults are maintained as readable files in `workspace/`. The agent
instructions favor targeted inspection, bounded tool calls, focused delegation,
public APIs, stale-work cancellation, and explicit verification. The quick API
reference separates implemented calls from the larger aspirational module guide.
The starter is an on-demand counter window with profile storage and managed
cleanup; it creates no world objects and runs no frame loop.

Existing workspaces receive updated managed guidance without Reset. The server
upgrades starter/reference files only when their complete bytes match a known
shipped version. Edited files and notes outside the guidance markers remain
unchanged. Source and packaged installs use the same compact defaults.

### Cleaning up the workspace

Both removal paths are confirmed in the renderer, resolve the target through
the same no-symlink sandbox walk the review path uses, and are not undoable.

- **Delete** removes one selected file, from the actions row or the row's
  context menu. The containing directory stays in place, and a deleted import
  also leaves the pending-attachment tray. `AGENTS.md` and `README.md` are
  rejected: the server rewrites their managed guidance block on every workspace
  request, so a piecemeal delete could not stick. Reset rebuilds them instead.
- **Reset**, beside the file-list refresh control, deletes every file and
  directory in the private workspace and restores exactly the scaffold above,
  including a fresh starter `module.js` and the bundled references. It also
  clears unsent attachment copies and any frozen review of a workspace file. A
  planted symbolic link is unlinked in place, never followed. The server
  refuses to reset while a Codex turn is running or starting, so stop the turn
  first; the window also holds Reset back while a dropped file is still being
  read or uploaded, since that copy would land in the rebuilt sandbox.

The injected `grid_ai_dev_restricted` permission profile exposes only that
directory as a read/write workspace, plus Codex's minimal runtime files, with
network access disabled by default. It also grants read-only access to Grid's
Node runtime and its loaded runtime libraries. A server-owned `node` launcher
is added to the child PATH; `GRID_NODE` provides the same launcher explicitly
when a login shell overrides PATH. Packaged builds use Electron's bundled Node
in Node mode. Self-contained local generators can create textures and other
assets in the workspace without escalation or an installed system Node.
The runtime directory is outside profile workspaces and is not writable by
sandboxed commands. It does not alter the user's global Codex config. If
the installed Codex cannot enforce this profile, AI Dev fails closed.

Requests for broader command, filesystem, or network access use the normal
Codex approval flow in both Sandbox and Repository modes. Grid shows the
requested command and scope before granting anything; broader grants are
limited to the command/turn rather than persisted for the session. A host
policy block or expired request is reported separately from a user decline.
Historical policy blocks appear as **Blocked by Grid policy**, with an explicit
notice that no user rejection was recorded, rather than **Codex stopped**.

On native Windows, AI Dev passes the process-local `features.prefer_mxc=true`
setting so current Codex uses MXC when the device and managed policy support it.
The legacy elevated sandbox requires effective `:root` read access and cannot
run this restricted-read profile. If thread creation fails while loading
`AGENTS.md` with that error, use a current Codex CLI on an MXC-compatible host,
or run both Grid and Codex in WSL/Linux. AI Dev does not add root-wide reads or
disable sandboxing as a fallback. See the
[Windows sandbox documentation](https://learn.chatgpt.com/docs/windows/windows-sandbox)
for device requirements and the MXC compatibility check. This preference does
not change the user's saved Codex configuration.
The Codex child environment includes `LOCALAPPDATA`, which MXC requires for
host sandbox preparation; unrelated environment variables and secrets remain
excluded by the adapter's allowlist.

Repository mode is available only when `GRID_AI_DEV_REPO` identifies a real
Grid checkout. Each repository thread requires a fresh profile-signed
confirmation and still runs with network disabled:

```bash
GRID_AI_DEV_REPO="/absolute/path/to/grid" npm run mvp
```

## In-space actions

Space content uses built-in Grid objects, components, actions, attachments and
Prefabs by default. External modules are created only when explicitly requested.
The live catalog distinguishes installed Grid capabilities from the subset
available to AI Dev; it does not infer that an unexposed capability is missing.

Native tools include `grid_component_catalog`, `grid_inspect_components`,
`grid_edit_components`, `grid_component_action`, `grid_assets`, and
`grid_prefabs`. The live component registry is the source of truth: every
registered built-in or external-module component is authorable on its declared
object/space target kinds. There is no component-type allowlist. Unloaded
component records remain opaque and removable; re-register the definition to
edit their properties again. Catalog pages include `nextCursor`, target kinds,
property schemas/defaults, action names/descriptions and any declared argument
schemas. `property` narrows a large schema or inspection reply.

Use `target: {kind: "object", id: "..."}` or `target: {kind: "space"}`; the
latter addresses the active layer. `entityId` remains an object-only alias.
Mixed object/space batches use the normal component transaction, revision,
rollback and undo path. Space edits require `space:modify`; Plaza and background
layers are not tool edit targets. Definitions, permissions and target revisions
are checked again after asynchronous preparation. A module reload cannot swap
in a different definition underneath an accepted edit.
Nested native action lists use the core's schema action discovery, including
Timeline/source-asset cues and external-module fields. Targets and physics
arguments are checked before commit and in future `set-property` configuration.
Disabling or toggling a body used by an active joint is rejected. Expanded
authoring requires the updated core's schema action discovery support.

`grid_assets` lists assets in the active space, profile Inventory and registered
module resources/defaults, resolves
selected metadata to manifests, and lists/imports files from the private AI Dev
workspace. Workspace imports are limited to 10 MiB and store the file through
the ordinary Grid file pipeline into Inventory. Guarded imports recheck the
profile, module identity, cancellation and authority in the save queue. Imports
become visible only after a successful save. A cancellation during persistence
restores the original profile's document before later saves proceed, including
across Inventory/storage reloads; a failed restore is reported explicitly. The
file remains available independently of world undo. Use relative workspace
paths; imports cannot read arbitrary host files or fetch URLs. Asset replies
and component inspection omit private paths and share capabilities. Component
asset assignments resolve a currently available source, strip local file
reference fields and prepare sharing for the destination through `core.files`.
Discovery is bounded; if `truncated` is true, narrow to an Inventory folder.
Imports remember their exact Inventory location even beyond the traversal cap;
using a remembered asset checks that its item and hash still exist.

`grid_component_action` invokes a registered runtime action on an editable
active host using its inspected revision. Argument objects are bounded JSON;
physics actions require the catalog's value-vector contract. Optional
`validateArgs` functions supplied by external action definitions are honored;
when no argument schema/validator is declared, the registered runtime action
validates its own arguments. Native consent, authority and editor-only action
gates still apply. Arbitrary action return values are not exposed. Runtime
actions may not create undo entries, so inspect their resulting status/state.

Declared component fields may include source, graphs, shader configuration and
asset references. Normal creator grants, quotas, shader consent and module
lifecycle rules still apply; editing configuration does not grant additional
host access or install code. Creating a new external module remains a separate,
explicitly requested and reviewed workflow. File/window/browser management and
specialized service operations that are not registered component actions still
need their own tools or native UI; this is full registry component authoring,
not blanket access to every host service.

Physics authoring includes Physics Collider, Rigid Body and Physics Joint.
Enabled joint targets must resolve to distinct enabled rigid-body components on active editable
objects, including bodies created later in the same batch. Null `bodyA` uses
the host body; enabled joints need explicit `bodyB`. Body removal/history check
dependent active joints outside the batch, including when disabling a body. Disabled joints may be staged
without targets. Force/impulse actions use `args: {value: {x, y, z}}`; wake and
reset (Reset to Start Pose) use empty arguments. Physics vectors and
force/impulse components are bounded to ±10,000; collider geometry lists to 128
entries. Joints accept limits, motors, spring damping and `collideConnected`
through their live schema. The solver is substepped XPBD with real contact
manifolds; still verify actual simulated motion, and use the `physics lab`
scenarios (docs/PHYSICS.md) as reference setups.

Edits use stable component IDs and revision-checked transactions. IDs must be
unique across loaded object and space hosts, including inactive layers; the
check also runs during asynchronous preparation and history restoration.
Nested action-valued property writes use the same native target/value checks
as direct edits, and the catalog reports AI Dev's supported bounds. Dry runs
validate the complete proposed graph without writing. Batches accept up to 16
object/space targets, 32 operations per target and 128 operations total within
64 KiB. Earlier
commits roll back if a later commit fails; newer conflicting edits are never
overwritten by rollback. One undo entry covers the batch; its registration must
succeed before success is reported. A UI reload or rejected history registration
fails the batch and rolls back committed edits. Configure initial
state/timer side effects only after all linked targets exist. Built-in object
and authority permissions still govern interactions, including public triggers.

Reads and dry runs have a separate 1,000-call turn allowance shared with native
sub-agents. Tool replies report remaining read/edit allowances, so inspection
continues when edits are exhausted. New primitive dimensions support 0.001–50
scale, and `group` is a transform-only root or hinge pivot. The built-in animator
adds `toggle` for smooth movement between endpoints, including its first use
and mid-animation reversal. Older cores advertise only their actual actions.

`references/NATIVE_AUTHORING.md` includes separate light-switch, hinged-door,
portable Prefab, and Buddhist temple acceptance recipes. Workspace refreshes
after turns finish and load controls explain unmet review/syntax prerequisites.
Older conversations show Upgrade tools to create a current continuation while retaining the original in Archive.
Native Prefab capture and placement require the core's advertised guarded APIs.
Capture also requires the authorized-capture capability: every included object
must permit duplication, including nested attached descendants. Authority is
checked before serialization and again after asynchronous work and in the save queue.
They cancel on profile, world, permission or lifecycle changes, including
thumbnail/manifest preparation and queued library writes. Older cores report
the need for a core update instead of running an unguarded operation.

### Object Properties, hide/show, duplication and undo/redo

AI Dev 0.19.3 adds five tools (toolset 5):

- `grid_inspect_object_properties`: returns a live schema and scalar values for the object's applicable native Properties controls.
- `grid_set_object_properties`: validates a patch against that schema before applying it through native persistence and undo. Includes display labels, name-tag/model visibility, appearance/motion, file double-click, media volume/rate, loop/autoplay/bezel and model-axis controls where applicable. Edit display labels and model orientation separately to retain the native legacy correction.
- `grid_set_visibility`: hides/shows 1–32 active objects with all-target permission checks and one undo entry.
- `grid_duplicate_entities`: inspect the complete assembly, then apply the exact plan with an optional world offset. Attached descendants are included by default; linked Prefab instances stay complete. At most 32 copies, with fresh IDs and remapped internal component/action/attachment links. External links are retained. Missing component definitions must be registered first. Folder copies start collapsed. Cancellation, stale context or partial failure rolls back the copies.
- `grid_history`: inspect native undo/redo heads, then apply an available entry with its exact ID, object targets and space flag. It checks current permissions and profile/layer, refuses intervening edits, and never skips an opaque native history entry. Opaque entries can still be applied with the user's native Undo/Redo controls.

Inspection consumes read allowances. Visibility and duplication charge each target; history charges each object plus any space target. The tools require the updated core/server and a current conversation; use Upgrade tools for an older chat. See `workspace/references/NATIVE_AUTHORING.md` for call examples.

### Remaining object-tool gaps

Moving existing objects to another layer and intrinsic torus-dimension edits after creation still have no dedicated tool.

Layer creation/switching, loading/importing/deleting saved worlds, and changing
object ownership/access policies also have no direct world tool. Tools operate
on the active layer; they deliberately exclude inactive layers, arbitrary host
files, raw renderer evaluation and private DOM/window contents. Import and batch
size limits, per-turn budgets, native permissions and code/shader consent still
apply. These are distinct from missing tool capabilities.

The adapter registers fixed Codex dynamic tools at thread start:

- `grid_observe_space`
- `grid_inspect_modules`
- `grid_remove_entity`
- `grid_move_self`
- `grid_look_self`
- `grid_capture_avatar_pov`
- `grid_spawn_primitive`
- `grid_transform_entity`
- `grid_rename_entity`
- `grid_set_movement_locked`
- `grid_interact_entity`

DEV follows an inspect → act → verify workflow for authorized tasks. Observation
accepts a `query` over public names, types, and IDs, an exact `entityId` for
verification, and `after`/`limit` pagination (up to 25 objects per call). Use the
returned `nextCursor` as `after` with the same filters. `total` counts active
objects, `matchedTotal` counts matches, and `truncated` means more results remain.
Observations include `movementLocked`. `grid_set_movement_locked` sets that flag
for 1–32 distinct active objects, preflighting all modify permissions before
writing. Locks prevent direct dragging and preserve physics, animation and
interactions. They persist, sync to peers and share one undo entry per batch;
children are explicit targets, not implicitly included. Each target consumes
one world-action allowance. The tool requires the updated core's
`core.ui.setEntitiesMovementLocked` API. AI Dev 0.19.1 also requires the updated
server and a current conversation (toolset 6); older conversations offer Upgrade tools.
Large responses may return fewer objects to fit the transport budget. Pages are
live observations; after world changes, restart the search or verify exact IDs.

World edits require the updated core's `runWorldMutation` guard. Another tool edit or native undo/redo is refused while an asynchronous edit (including rollback) is in progress; tools must retry after completion and re-inspect history before undo/redo. Reads and camera framing remain available. Interaction dispatch waits for asynchronous handlers and nested trigger messages, including failure cleanup. Scheduled event handlers without a completion acknowledgement are refused before dispatch by the tool path; native pointer interactions retain their existing behavior. This guard does not pause simulation or remote replication.

Module inspection reports only live IDs, names, versions, and lifecycle states
for up to 25 modules per page. Pass `nextCursor` as `after` for more, or supply an
exact `moduleId` to check one module. A loaded module still needs its behavior tested. Object removal uses the
ordinary permission-aware delete action and undo history; it does not delete
underlying file bytes. DEV can use it for requested removals or to clean up an
object it created for the current task.

**AI Dev settings → Stand on ground** defaults on for spawned avatars. Gravity,
ground snapping, steps, slopes, platforms and obstacle sliding use Grid's capsule
controller; turning it off allows direct flying movement. The avatar remains
optional. **Dismiss here** cancels walks and removes its
controller. Grounded avatars do not bob or spin while working.

`grid_observe_space` includes `self` with position, yaw, pitch, movement mode,
grounded state and whether a walk is in progress. `grid_move_self` walks toward
an absolute position or an offset at 2 m/s by default (`speed`: 0.1–4), for at
most ten seconds per call. Absolute Y is advisory in walk mode: elevation
follows terrain; offset Y must be zero. The result reports `reached`/`blocked`
and the actual pose. With `relativeTo:"avatar"`, offset +Z is forward and +X is
right. Use smaller steps and inspect the result when navigating clutter.
Flying moves directly.

`grid_look_self {yaw,pitch}` turns the avatar with absolute radians (yaw 0 faces
world +Z; positive pitch looks up), or use `{lookAt:{x,y,z}}`. It leaves the
user's camera alone. `grid_capture_avatar_pov {}` returns a native scene image
from the VRM eyes/head when available, with an estimated eye height for the
default capsule. Its metadata identifies that source. Captures hide the bot's
own visual, exclude DOM/private panels, refuse immersive XR, and render to a
detached target without moving or reframing the user's camera. POV and look
tools never create a missing avatar. Walks cancel on profile, session, space,
permission or dependency changes. After a core/physics reload the controller
is recreated from the avatar's current pose.

After updating AI Dev, restart the Grid server and select **New conversation**
to receive the new tool definitions. Saved Codex conversations retain the tools
registered when they were created; their histories remain available.

Tool calls return to the exact Grid window that starts the current turn; they
are never broadcast to every tab or player. The client verifies that the active
Grid public key still owns the capability session, validates and bounds every
argument, then uses generic `core.ui` actions. Those actions enforce active
layer membership and normal Grid permissions and reuse undo, persistence, and
visitor-authority flows. A turn has a bounded action count and outstanding calls
fail on timeout, interruption, disconnect, thread close, or add-on shutdown.

## Window privacy

Window-placement privacy is a Grid feature, not an AI-specific panel. Every
managed desktop window has a privacy button in its title bar. AI Dev starts
private by default, but the same control works on other windows:

- Public placement shares the registered window kind and serializable params.
- Private placement shares only a generic blank anchor; reconstruction details
  remain in the owner's profile-scoped local storage.
- Privacy cannot change while the window is placed. Retract it to the desktop,
  toggle privacy, and place it again.

Private placement protects the live DOM surface from peers; it is not encrypted
at-rest secret storage. The visible DEV capsule is intentionally public
presence and rotates while Codex is working.

## Packaged macOS app

The add-on and its tests/assets are copied into the macOS package. For local
packaging QA, use the unsigned, non-distributable build:

```bash
npm run build:mac:unsigned
```

Use the resulting app under `dist-electron/`. Release `npm run build:mac`
requires signing/notarization credentials; `build:mac:local` is signed but
unnotarized and is also for local testing. Quit any running copy before
installing a release DMG.

## Codex CLI discovery

On Windows, AI Dev tries a configured executable and `codex` on `PATH`, then
looks for npm's `codex.cmd` in absolute `PATH` directories and `%APPDATA%\npm`.
It launches the package's native x64 or ARM64 `codex.exe` directly for both
the version check and sign-in. For a custom installation outside those paths,
set `GRID_CODEX_BIN` to the full path of `codex.exe` and restart Grid.

On macOS, the packaged app locates Codex
through `PATH`, the current `Codex.app/Contents/Resources/codex-cli/bin/codex`
launcher, and the older `Contents/Resources/codex` layout. It checks both
`/Applications` and `~/Applications`, plus common Homebrew executable paths.
Each candidate must successfully answer `--version`; a broken npm wrapper does
not prevent trying the app bundle. Set `GRID_CODEX_BIN` to an absolute executable
path to prefer a particular installation. If no working CLI is found, AI Dev
shows installation instructions: run `npm install -g @openai/codex` in a terminal
on the computer running Grid, then restart Grid and reopen AI Dev.
Gatekeeper/signing constraints depend
on the packaging mode and remain separate from AI Dev.

AI Dev checks the selected Codex installation every 30 seconds and before new
work. If its version, executable, or bundled code-mode helper changes, Grid
automatically reconnects when its conversations and agents are idle. Running
turns, tool calls, approvals, sign-in, and chat maintenance finish first. Loaded
chats resume with their existing profile, workspace, model, and message version;
archived chats stay inactive and prompts are never replayed. An incomplete
installation is retried. If a saved conversation cannot resume, its transcript
is retained and the next explicit message retries the existing recovery path.

If the Codex process exits unexpectedly, Grid marks active turns interrupted,
expires their approvals and stops queued delivery. Review the workspace and
world before continuing. An action may already have committed even if its
result was lost. Pending messages and attachment references stay in the
transcript. Resend only what you still want to run.

Grid starts a replacement, checks its restricted permission profile and
resumes loaded conversations before accepting new work. A failed chat stays
available for an explicit retry. If the process itself cannot reconnect, run
`ai_dev status` in the Grid console after correcting the problem. Backend logs
include the PID, exit code, signal, uptime, protocol failure reason and selected
stderr keywords. Raw stderr can contain private content and is omitted.

## Security boundaries

- `/api/addons/ai-dev` accepts only loopback upgrades from a trusted localhost
  browser Origin and never joins Grid's roster, P2P mesh, or broadcast fan-out.
- A profile proves possession of its unlocked P-256 identity and then requires
  an explicit, socket-bound local authorization confirmation.
- The random session secret is stored through profile-scoped Grid storage and
  is never placed in world data or window params.
- Threads, replay, approvals, and Grid actions belong to one capability
  session. Another profile cannot read, approve, interrupt, or execute them.
- Command, file-change, and permission escalation still require the existing
  approval flow. Sandbox defaults remain restricted; broader grants require
  an explicit user decision and do not persist for the session.

External JavaScript modules remain trusted renderer code after a user installs
them. The Codex sandbox and world-action allowlist do not turn installed module
JavaScript into a fine-grained capability sandbox.

## Verification

The add-on-specific tests stay with the add-on:

```bash
GRID_DISABLE_P2P=true node --test public/modules/ai-dev/test/*.test.mjs
npm run test:addons
npm run test:modules
npm run test:windows
npm run test:objects
npm run test:spaces
npm run smoke:test
npm run build
```

For release validation, reload `ext.ai-dev` twice and reload `core.ui`,
`core.entities`, `core.components`, `core.spaces`, and `core.network`. Exercise conversation
formatting, an observe/create/transform/interact sequence, undo/redo,
persistence, and two-profile privacy. In Electron, confirm the same flow on the
packaged HTTP path.

## Scene authoring (0.7.0)

DEV can create complete layouts with `grid_create_batch`: up to 32 primitives,
validated before placement, with rollback and one undo entry. Each object counts
against the per-turn world-action limit. Both batch and single creation accept
rotation (radians), defaulting to zero rather than facing the camera. Tori also
accept `torusRadius` and `torusTube`, so thin orbital rings need only one object.

`grid_set_presentation` edits color, opacity, wireframe, bobbing, and per-axis
rotation with a bounded speed in degrees per second. `grid_configure_component`
creates or edits a bounded `material-surface` or point/spot `light` component.
Material controls include tint, emission, roughness, metalness, and opacity.
A `toggleLabel` adds an owner-only interaction that toggles that component on the
same object. Component edits use revision-checked transactions and undo; no
arbitrary scripts, asset URLs, or cross-object action targets are accepted.
Inspection includes authored appearance, motion, torus dimensions, and a bounded
allowlist of light/material properties, never full component records.

`grid_frame_entities` frames up to 64 visible active objects using the local
perspective navigation camera; it refuses XR, orthographic, and cinematic views.
`grid_capture_scene` returns a native image to the embedded Codex agent, using
the same scene-only capture boundary as MCP screenshots. Frame and capture to
verify appearance; `visible: true` alone does not establish camera visibility.

`grid_save_space` creates a new named active-layer snapshot in **Space Map →
Saves**, without overwriting existing saves. `grid_export_space` starts a local
download of a named save. These tools return IDs, names and sizes only: snapshot
bytes, private window records and file contents are never sent to the agent.
They do not publish or upload the scene.

### Asset-free procedural materials

Use `grid_configure_component` with `type: "material-surface"` and
`mode: "surface-shader"`. Built-in presets include `marble`, `contours`,
`energy-grid`, and `plasma`, plus `hologram`, `pulse`, `scanlines`, `iridescent`,
and `posterize`. The four new presets use `shaderColorA` / `shaderColorB` for
their palette. `shaderScale` (0.1–20) controls pattern density, `shaderSpeed`
(0–4) multiplies animation time, and `shaderIntensity` blends the effect.
Use speed zero for stationary stone. Palette and motion edits update uniforms
without rebuilding the shader. These built-in programs need no asset downloads
and work with Custom shaders disabled; AI Dev cannot submit custom GLSL.

Example properties for a warm stone surface:

```json
{
  "mode": "surface-shader", "shaderPreset": "marble",
  "tint": "#ffffff", "roughness": 0.65,
  "shaderColorA": "#eadfc9", "shaderColorB": "#332a23",
  "shaderScale": 1.2, "shaderSpeed": 0, "shaderIntensity": 1
}
```

The same controls appear in **Material / Surface → Surface shader**. Marble,
contours, and plasma use object-space coordinates; Energy grid uses mesh UVs.
These are surface color/light effects, not displacement or a replacement for
scene lighting. Bright patterns do not illuminate nearby objects; add a light
component when that is needed. Frame and capture the result to verify it.

### Natural environment surfaces

The same component includes `stone`, `dirt`, `grass`, `water`, `wood`, and
`floorboards`. These generate color and bump shading procedurally, before the
ordinary lit-material calculation, so highlights remain untinted. Unlit
materials receive the color pattern without bump lighting. No image, normal
map, downloaded texture, custom-source permission, or extra render pass is
required.

| Preset | Use | Suggested roughness |
| --- | --- | --- |
| `stone` | Mottled rock, paving, walls | 0.85 |
| `dirt` | Clumped soil and fine grit | 0.95 |
| `grass` | Patchy, directional ground cover | 0.9 |
| `water` | Animated ripple normals on horizontal surfaces | 0.12 |
| `wood` | Continuous grain for furniture and beams | 0.45 |
| `floorboards` | Staggered planks with seams and per-board variation | 0.5 |

Natural presets use their own colors by default (`shaderUsePresetPalette:
true`). Explicit `shaderColorA` or `shaderColorB` in an AI Dev edit selects a
custom palette; set `shaderUsePresetPalette: true` to restore the defaults.
`shaderRotation` (0–360 degrees) turns grain/plank direction, and `shaderRelief`
(0–1) controls normal detail without changing geometry, collision, or shadows.
Only water animates; the other natural surfaces stay still regardless of speed.
Higher `shaderScale` increases density. Natural presets default to constant-size,
object-aligned coordinates, so resizing does not stretch their pattern. Choose
`shaderMapping: "world"` for seamless alignment across adjacent objects, or
`"object"` for legacy stretching. Floorboards project onto flat faces.

Floorboard seams use integrated pixel coverage and the grain fades toward its
average at distance, avoiding sharp height steps at plank boundaries. Stone and
soil combine restrained broad color variation with finer mineral/grit relief.
Their noise uses stable integer lattice hashing, smooth cell interpolation,
and analytical bump gradients to avoid cell-boundary lines and nested screen
derivatives. The WebGL regression at `/test/fixtures/mineral-gradients.html`
(served by `npm run dev`) checks 4,096 gradients, including cell boundaries.

Grass is a ground material rather than individual blades. Water shades an
existing surface with crossing ripple normals, a stable body color, and a
view-dependent procedural sky sheen. The sky is an approximation, not a
reflection of scene objects. Water does not simulate fluids, refract the scene,
or create waves in geometry. It also responds to Grid's existing lights and any
environment lighting already provided by the host material; use a low roughness
for distinct highlights. Unlit materials receive only the body color.

### Testing custom core images from MCP

Enable Codex delegation, then **Enable core image testing** in AI Dev → Options.
This opt-in lasts for the current testing connection and allows machine-wide core
selection plus reload of the connected client. Deliberate core reloads retain
delegation and its current core-image opt-in through a one-use handoff, bound to
the same authenticated AI Dev session, profile, and tab URL, expiring after two
minutes. No tools can run while the renderer is disconnected; outstanding work
is cancelled. The native endpoint and its credential remain unchanged after
resume. Explicit disconnect, ordinary socket loss, profile changes, module
unload, expiry, or application/server shutdown still revoke access. No grant is
saved as a persistent profile preference. Enable Developer Mode separately
in Cyberdeck → System → Updates → Core runtime when testing unsigned images.

1. Build your checkout with `npm run build:core-image`.
2. Call `grid_dev_core_image` with `action: "install"` and an absolute `path` to
   the resulting `.gridcore` on the Grid host (maximum 70 MiB). The existing host
   verifier checks compatibility, hashes, and signature policy; install does not
   select or run the image.
3. Use `action: "activate"` with the returned `imageId` to select it for next boot.
4. Save your work, then use `action: "reload"`. This reloads the connected page,
   temporarily disconnects the renderer, and may require unlocking the profile again.
5. Let the same-profile testing connection resume, then use `action: "status"` to
   compare `running` with the configured/pending image and check boot success.
   A scheduled reload alone is not proof that the image booted successfully.

Use `action: "bundled"` followed by reload to return to the bundled recovery core.
Boot confirmation and rollback remain handled by the existing core-image runtime.
Core images replace the complete JavaScript core graph on clean boot; changes to
Electron, the backend, or this external AI Dev add-on need their own update.
An older installed AI Dev package must first be updated to expose these tools.

MCP core-image mutations require a core runtime that advertises abort-signal
support. Older cores are refused rather than ignoring cancellation; update them
through the Core runtime settings first. Disabling the opt-in, disconnecting
delegation, or unloading AI Dev aborts outstanding requests. Cancellation does
not undo an operation that the host has already committed.
