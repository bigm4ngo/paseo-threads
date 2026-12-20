Threads adds side chats, a fork tree with merge-back, edit and retry from any earlier turn, and cross-provider handoff to every agent. Open it from the **Threads** pill above the composer, the Command Center, or the `/btw`, `/side`, `/fork` and `/handoff` commands. It appears as a **Threads** panel in the Explorer with four tabs.

## Side chats

Ask a question beside the current agent without adding to its history. `/btw` starts a read-only **Advice** chat; `/side` starts a **Work** chat that may change files. Each side chat runs in a hidden background agent that receives the parent's recent messages. On desktop and web you can attach files and images, or paste them into the message box. Images go to the model directly; other files are saved on the daemon machine for the side agent to open. A side chat takes a one-time copy of the main session's recent messages; markers in the transcript show which turns it received and when, the chat menu groups chats by how current that copy is, and **Refresh context** gives the next message the latest messages. Replies stream live. You can copy any message, and edit a message you sent to get a new reply. You can steer a running reply, stop it, answer the side agent's permission requests, and switch its model, thinking level and mode from the selector in the side-chat composer at any time. Any ready provider works. On providers without a plan or read-only mode, such as Pi, Advice mode is enforced by instructions only.

When a side chat is useful, **Merge back** sends its findings to the parent. You can edit them first or condense them with **AI Distill**, then insert them into the parent's draft, send them (queued after the parent's current turn, or steered into it), or copy them. **Promote** turns a side chat into a full agent in the same workspace or a new git worktree.

## Fork tree

Fork an agent with its full history, an AI-distilled brief of it, or no history. The fork tree records which agent came from which: forks, turn branches, edit-retries, handoffs, promoted side chats, and agents you link by hand. Each node shows its status, model, branch type and workspace. You can open any node, merge a child's work back into its parent, and delete a fork's isolated copy (its worktree folder and branch); unsaved work in it is named first and must be confirmed.

## Turns

Lists the agent's turns. **Edit & Retry** starts a new agent with the turns before N as history and your revised prompt. **Branch here** carries turns 1 to N and a new prompt. Both can switch model and thinking level, and can run in the same workspace or a new isolated git worktree. Files on disk are never rewound.

## Handoff

Moves a task to another model or provider. Choose which turns to carry (all, the last 5, or a custom set), the target model and the workspace mode. The transfer manifest lists what moves, what stays behind, and any risks. You can edit the handoff packet or condense it with AI Distill before launching.

## Safety

Launching in the same workspace while the source agent is still running is blocked unless you choose to run both. A new worktree starts from committed HEAD, so uncommitted edits stay in your checkout; it needs the agent's folder to be inside a git repository. When it is not, you can opt in, after a warning, to a worktree of a repository you pick inside that folder or by path; the fork opens as a tab and works in that worktree, created inside the folder under .threads-worktrees/.

## Sidebar view

An optional sidebar view, **Threads: forks nested**, shows the session list with each fork nested under the agent it came from. A pinned **Threads** bar at the top lets you switch between **Unmerged** and **All** forks, fork trees start closed behind a chevron button beside the age, hovering a row replaces the age with Archive and a **⋮** menu (workspace rename, pin/unpin, copy path/branch/ID, and archive), project tiles reuse Paseo's own project icons on Paseo 0.22+ (with a matching generated fallback on older hosts), and projects and workspaces keep the default view's order. Pick it in Settings → Sidebar → Sidebar view.

## Settings

Under **Settings → Plugins → Threads**:

- **Default model**: the model and thinking level new side chats start on; by default the main chat's. Each chat can still switch from its composer.
- **Context from the main session**: how many recent parent messages a new side chat receives.
- **Archive idle side-chat agents**: archives hidden side-chat agents after a period of inactivity. Transcripts stay, and the agent restarts on the next message.
- **Allow interactive cards in side chats**: off by default. Some plugins teach agents to answer with interactive cards that only Paseo's main chat view can draw. When off, side-chat agents follow only Threads' instructions and answer in plain text. When on, they keep those instructions, and a card appears in the side chat as a placeholder with an Open button that shows the reply in its own tab.
- **Attach side-chat agents to their parent**: archiving the parent then archives its side-chat agents.
- **Hide Paseo's built-in Fork button**: off by default. On desktop and web, hides Paseo's own "Fork chat from here" button so forks go through Threads and appear in the fork tree. It relies on an internal Paseo detail, so a future Paseo release may show the button again. It has no effect on iOS or Android.
- **AI Distill model and thinking**: the model for the short-lived helper agent that condenses merge-back findings and handoff packets. It does not affect side chats; by default the source agent's model.

## Setup

No accounts or tokens. It uses the providers and models you already have in Paseo. Requires Paseo 0.17.4 or later on the daemon and the app. The new-worktree option needs the project to be a git repository.

## Data and privacy

- **What goes to model providers.** Everything Threads does runs through ordinary Paseo agents on the provider and model you pick. A new side chat sends that provider your question, the last messages of the main session (8 by default, configurable), the side chat so far, and any attachments. Branches, retries, handoffs and promotions send the selected turns or transcript to the target model. AI Distill sends the text it condenses to the AI Distill model.
- **What stays on the daemon machine.** Side-chat transcripts and the fork tree are stored in `$PASEO_HOME/plugin-data/paseo-threads/state.json`. Attachments are kept in an owner-only `uploads` folder beside it until you delete the chat.
- **What it runs.** It runs `git status` in the agent's directory to show branch and uncommitted-change warnings. Worktrees are created by Paseo itself. It makes no network requests of its own and installs nothing.
- **Read-only modes.** Advice side chats and the AI Distill helper run in the provider's read-only mode, such as Claude's plan mode. On providers without one, such as Pi, they are only told not to change files or use tools, and the side chat says so.

## Limits

- History reaches new agents as a text attachment of prompts, replies and tool names. Raw tool output, reasoning, images from earlier turns and provider session state are not carried.
- Attaching files is not available on iOS or Android, because Paseo gives plugins no file picker there.
- Stop works by reopening the side agent's session, which interrupts its turn.
- A merge-back queued behind a running parent turn waits inside the plugin and is dropped if the plugin reloads first.
- Worktree branches it creates (`threads/...`) stay in your repository after their workspace is archived.
