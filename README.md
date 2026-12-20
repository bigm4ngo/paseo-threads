<p align="center"><img src="assets/icon.png" width="96" height="96" alt="Threads logo"></p>

<h1 align="center">Threads for Paseo</h1>

Side chats, a fork tree with merge-back, edit & retry from any earlier turn, and cross-provider handoff for [Paseo](https://paseo.sh).

This is a Paseo-native port of [dsh-threads](https://github.com/bigm4ngo/dsh-threads), a plugin for DeepSeek Harness (DSH). It keeps that plugin's features and workflows, reimplemented on `@getpaseo/plugin` with React Native UI, so it runs on desktop, web and mobile Paseo clients.

![A side chat reads an attached receipt and finds the extra cent, while the main chat stays untouched](assets/screenshot-side-chats.png)

<p align="center">
  <img src="assets/screenshot-fork-tree.png" width="49%" alt="Fork tree with an edit-and-retry branch, a fork and a handoff">
  <img src="assets/screenshot-handoff.png" width="49%" alt="Handoff transfer manifest showing what moves and what stays behind">
</p>

## Requirements

- Paseo `>=0.17.4` (daemon and app)
- Git, only for the "new isolated git worktree" workspace mode

## Install

Install **Threads** from Paseo Cafe once it is listed, or straight from GitHub:

```bash
paseo plugin install github:bigm4ngo/paseo-threads
```

Or from a local checkout:

```bash
git clone https://github.com/bigm4ngo/paseo-threads.git
paseo plugin install "$PWD/paseo-threads"
```

The plugin has no runtime dependencies, so no `npm install` is needed to run it.

## Usage

Open the **Threads** panel in the Explorer from any agent:

- the **Threads** pill above the composer,
- the Command Center (`Threads: Side chats`, `Fork tree`, `Edit & retry a turn`, `Hand off`),
- or a slash command:

| Command | What it does |
| --- | --- |
| `/btw [question]` | Opens Side Chats. With a question, starts a read-only **Advice** side chat. |
| `/side [question]` | Same, in **Work** mode (the side agent may change files). |
| `/fork [first prompt]` | Forks this agent with its full history into the same workspace and opens the Fork Tree. |
| `/handoff [next instruction]` | Opens Handoff with the instruction pre-filled. |

The panel has four tabs.

### Side Chats

Each side chat runs in a hidden **background agent** in the parent's workspace. When it starts, it receives the last N parent messages (configurable) as a text attachment. Advice mode picks the provider's plan or read-only mode when one exists and instructs the agent not to change state. Replies stream live. While a reply runs you can **Steer** it, **Stop** it, and answer the side agent's permission requests.

- **Model and mode**: the side-chat composer has a model selector like the main composer's, covering every ready provider (provider tabs, each with its own search), a thinking level, and Advice/Work. A change applies from the next message, which starts a fresh side agent that receives the transcript so far. Providers without a plan or read-only mode, such as Pi, enforce Advice mode through instructions only.
- **Composer**: the chat header and the composer stay on screen while the messages scroll. On desktop and web, Enter sends (or steers a running reply) and Ctrl+Enter or Shift+Enter adds a new line.
- **Attachments**: on desktop and web, **Attach** or pasting into the message box (e.g. a screenshot) adds files and images (up to 10 MB each, 20 MB per message). PNG, JPEG, GIF and WebP images go to the model as images. Other files are saved in a private folder, `$PASEO_HOME/plugin-data/paseo-threads/uploads/<chat>/`, and the side agent opens them with its file tools. Attachments show as previews above the message box and inside sent messages, like the main chat; they are kept with the chat until you delete it. Paseo gives plugins no file picker on iOS or Android, so the button is hidden there.
- **Copy and edit**: every message has **Copy**. Your own sent messages also have **Edit**: change the text and **Resend** to get a new reply. The messages after it are replaced, and a fresh side agent continues from the earlier transcript.
- **Merge back**: edit the findings or condense them with **AI Distill**. Then **Insert into draft** (into the parent's composer; if Paseo can't reach it, the findings are copied to the clipboard instead and you're told why), **Send to parent** (queue after its current turn, or steer into it), or **Copy**.
- **Promote**: start a full, visible agent from the transcript in the same workspace or a new git worktree. It is recorded in the fork tree.

- **Main-session context**: a side agent gets a one-time copy of the main session's last N messages when it starts (on the chat's first message, and again whenever its agent is replaced after an edit, a mode or model change, an idle timeout or **Refresh context**). Each copy is recorded and shown as a marker in the transcript, such as "Context: main-session turns 11–14, taken 2 Dec 4:10 pm · refreshed". The header says how far the chat's context reaches ("up to turn 12 of 15"). **Refresh context** costs nothing on click: the next message starts a fresh side agent with the latest messages and the side chat so far.
- **Chat menu**: side chats are listed in a dropdown grouped by context: **Current** (up to the main session's latest turn, or refresh pending), then **Up to turn N**, newest first, then **Unknown** for chats from before context was recorded.

Idle side agents are archived after a timeout (configurable), and their transcripts remain. Side agents left over from a crash are found by label and archived when the plugin starts.

### Fork Tree

**Fork this agent** starts a copy with **Full history** (the whole conversation as an attachment), **AI distilled** history (a hidden helper condenses it into a brief first, using the AI Distill model), or **No history**. A persistent lineage ledger of parent→child edges for `/fork`, turn branches, edit-retries, handoffs, promoted side chats, and agents linked with **Link existing agent**. Each node shows status, model, branch kind, side-chat count and workspace (worktrees are marked). Nodes open with one tap. A fork with an isolated copy shows its worktree path and a **Delete isolated copy** button: it archives the fork and deletes the worktree folder and branch, after a check that names any uncommitted changes or commits not on another branch and asks you to confirm deleting them. **Merge back** on a child gathers what the child did after it branched, lets you edit or AI-distill it, and delivers it to the parent.

### Turns

Reads the agent's canonical timeline and lists its turns.

- **Edit & Retry** on turn N: edit the prompt, then launch a new agent that carries turns 1 to N-1 as history.
- **Branch here** on turn N: carry turns 1 to N and give a new prompt.

Both let you pick the target model and thinking level, and the **same workspace** or a **new isolated git worktree**. Files on disk are never rewound.

### Handoff

Pick the turns to carry (**All**, **Last 5**, **Custom**), the target model and the workspace mode. The **Transfer Manifest** lists what *moves*, what *stays behind*, and any warnings. Edit the packet or condense it with **AI Distill**, then launch.

### Workspace modes

| Mode | Use it for | Behavior |
| --- | --- | --- |
| Same workspace | A sequential baton pass | Shares the directory, including uncommitted edits. Blocked while the source agent is running unless you choose **Run both anyway**. |
| New isolated git worktree | Parallel work or experiments | Paseo creates a worktree on a new `threads/<kind>-<id>` branch from committed HEAD. Your checkout is untouched. Needs the agent's folder to be inside a git repository. If it isn't (for example a folder holding several projects), tick **Use another git repository for the worktree**, read the warning, and pick one of the repositories found inside the folder or type an absolute path. The fork then opens as a tab in the current workspace and works in a worktree created inside the agent's folder under `.threads-worktrees/`; Paseo can't confine an agent to a subfolder, so it is told to stay inside it. |

## Sidebar view

Threads adds an optional sidebar view that nests each fork under the agent it came from, like a tree: project → workspace → forks → forks of forks. Turn it on in **Settings → Sidebar → Sidebar view → Threads: forks nested**; switch back to **Default view** any time.

- **Threads | Unmerged / All**, pinned at the top while the list scrolls, picks which forks are listed. **Unmerged** (the default) hides forks you merged back, unless an unmerged fork sits under one.
- Fork trees start closed. A row with forks under it shows a chevron button just inside the row's age; tap it to open or close them. What you open is remembered on this device, and the path to the agent you're in opens by itself.
- Hovering a row hides its age and shows **Archive** and **⋮** (more actions), like the default view. Workspaces support rename, pin/unpin (pinned rows stay at the top), copy path, copy branch, and archive; fork rows support copy working directory, copy agent ID, and archive.
- Project rows use Paseo's own project icon on Paseo 0.22+ (uploaded, automatic, and generated icons stay synced with the default view); older hosts fall back to the matching generated initial tile.
- Tap a workspace row to open it; tap it again while you're in one of its forks to go back to the parent session.
- Lanes started by the Compare plugin are nested under the agent they came from too.
- Rows are sized like the default view, and projects and workspaces follow the default view's order and its Sort setting (Manual, Created or Last prompt). Reorder by dragging in the default view, since this view has no drag-to-reorder. The default view's per-workspace menus aren't available here.

## Settings

**Settings → Plugins → Threads** (host-scoped):

| Setting | Default |
| --- | --- |
| Default side-chat model / thinking | same as the main chat |
| Context from the main session | 8 messages |
| Archive idle side-chat agents | after 15 minutes |
| Attach side-chat agents to their parent | on |
| AI Distill model / thinking | same as the source agent |
| Hide Paseo's built-in Fork button (desktop and web) | off |
| Allow interactive cards in side chats | off |

## How it maps onto Paseo

| dsh-threads | paseo-threads |
| --- | --- |
| Custom LLM streaming for side chats | A hidden background agent per side chat (`background: true`, labelled `paseo-threads.role=side`) |
| Session fork at a sequence number | New agent with a structured `text` attachment holding turns 1..N |
| Git worktree helper | `paseo.workspaces.create({ source: { kind: "worktree" } })` |
| Insert into draft | `client.composers({ agentId }).insertText()` |
| AI Distill LLM call | A background helper agent, archived in `finally` |
| `~/.local/state/dsh-threads/state.json` | `$PASEO_HOME/plugin-data/paseo-threads/state.json` (atomic temp-file + rename writes) |
| SSE events | A plugin subscription (`threads.events`) that refreshes open panels |

Paseo also has a built-in **Fork chat from here** action on assistant messages. It is quick but does not record lineage, switch model, or support merge-back. To keep forks in one place, enable **Hide Paseo's built-in Fork button**. On desktop and web, `client/web.ts` then adds a CSS rule that hides the button by its internal `data-testid`. This is not a public Paseo API: if a release renames that ID, the native button reappears and nothing else breaks. Native iOS and Android have no equivalent.

## Data and privacy

- **Model providers.** Everything runs through ordinary Paseo agents on the provider and model you choose. A new side chat sends that provider your question, the last messages of the main session (8 by default), the side chat so far, and any attachments. Branches, retries, handoffs and promotions send the selected turns or transcript to the target model. AI Distill sends the text it condenses to the AI Distill model.
- **Local storage.** Side-chat transcripts and the fork tree live in `$PASEO_HOME/plugin-data/paseo-threads/state.json`. Attachments live in an owner-only `uploads/` folder beside it until the chat is deleted. Settings are stored by Paseo.
- **Processes and network.** The daemon side runs `git status` (with an argument list, no shell) to show branch and uncommitted-change warnings. Worktrees are created by Paseo. The plugin makes no network requests of its own and downloads or installs nothing.

## Limits

- History is carried as text: prompts, replies and tool names. Raw tool output, reasoning, images and provider session state are not carried.
- The SDK has no turn-cancel call, so **Stop** reopens the side agent's session (`reload()`), which interrupts the turn.
- Advice side chats and the AI Distill helper run in the provider's read-only mode (an exact match such as `plan`). Providers without one, such as Pi, are only instructed not to change files or use tools; the UI says so when this applies.
- A queued merge-back waits inside the plugin process. Reloading the plugin before the parent's turn ends drops it.
- `/btw`, `/side`, `/fork` and `/handoff` take precedence over provider commands with the same name.
- Worktree branches it creates (`threads/...`) stay in your repository after their workspace is archived.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin reload paseo-threads
```

Layout:

- `index.client.tsx`, `client/`: React Native UI (panel, tabs, settings). `client/web.ts` is the only module that touches the DOM, and every export there is gated to web.
- `index.server.ts`, `server/`: the JSON store, the side-chat engine and lineage (branch, handoff, distill, merge-back).
- `shared/`: Zod RPC contracts and pure logic (turn slicing, manifests, attachment validation, key handling), unit-tested in `test/`.
- `assets/`: the app icon (`icon.svg` is the source of `icon.png`) and the listing screenshots, taken with sample data.

## License

[MIT](LICENSE)
