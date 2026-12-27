# SFTP Commander for Orca

**English** · [Deutsch](./README.de.md) · [Español](./README.es.md) · [Português (Brasil)](./README.pt-BR.md)

**Local and remote files, side by side in Orca.** SFTP Commander is a dual-pane file manager for your SSH hosts and Remote Orca Servers: browse, copy, sync, edit and follow logs without leaving the IDE.

**[Install from the Orca plugin directory](https://orca.dev/plugins/iret77/sftp-commander)** · [Changelog](./CHANGELOG.md)

![SFTP Commander](./assets/cover.png)

Based on **[SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) by [Hygor Fragas](https://github.com/hygorfragas)** — thank you, Hygor, for the groundwork. See [Credits](#credits).

## At a glance

| **Preview a folder sync** before anything moves | **Compare conflicts** before overwriting |
| --- | --- |
| ![Preview a folder sync before anything moves](./assets/screenshot-sync.png) | ![Compare conflicts before overwriting](./assets/screenshot-conflict.png) |
| **Hand a remote file to an agent** | **Follow logs live** with a filter |
| ![Hand a remote file to an agent](./assets/screenshot-agent.png) | ![Follow logs live with a filter](./assets/screenshot-log.png) |
| **Copy from server to server** | **Queue transfers:** pause, resume, reorder |
| ![Copy from server to server](./assets/screenshot-servers.png) | ![Queue transfers: pause, resume, reorder](./assets/screenshot.png) |

## Install

1. Open [SFTP Commander in the plugin directory](https://orca.dev/plugins/iret77/sftp-commander) and choose **Open in Orca**, then **Install**.
2. Open **SFTP Commander** in Orca's right sidebar. Your Orca hosts and the hosts in `~/.ssh/config` are already listed.

Requires Orca 1.4.248 or later. The plugin runs with full access, because it opens SSH connections and reads and writes your files; Orca asks before installing it.

## Connections

One list for all your hosts:

- **SSH hosts** configured in Orca (`orca host list`) and in `~/.ssh/config` (inheriting `ProxyJump`, `IdentityFile`, `ssh-agent` and VPN routes)
- **Remote Orca Servers** (`ssh-tunnel` linked automatically, plus servers paired via VPN IP with smart detection and one-click linking)
- **Manual SSH connections** (private key or user/password stored in the OS's encrypted keyring via `secrets:own`)

## Why SFTP Commander

SFTP Commander started from SFTP Bridge and is now an independent, actively maintained project. What you get:

- **Verified hosts:** SSH host keys are checked against your `known_hosts`, honouring `StrictHostKeyChecking`, `HostKeyAlias`, `UserKnownHostsFile` and `~/.ssh/config` aliases, before any password is sent.
- **No silent data loss:** renames, new files, backups, extracting and compressing do not replace existing files without asking, and downloads cannot write outside their target folder.
- **A reliable queue:** pause, resume and cancel work without corrupt or zero-filled files; cancelling a remote job stops its command on the server.
- **Your language:** English, Deutsch, Español and Português (Brasil), following Orca's interface language.

## Features

**Commander controls.** Split view is the default from 520 px unless you chose tabs. In a file list, use ↑/↓ to move the cursor, Space to mark entries, Tab to switch panes and Backspace to go up. Type to filter, then press ↓ to return to the list. Click path segments or use the history menu.

Press `/` in the file list and then **V** (view), **E** (edit), **C** (copy), **M** (move), **N** (new folder) or **D** (delete). Escape cancels. The bar shows the shortcuts for your language.

The same commands are clickable. Copy, move and delete act on visible marks or, without marks, the cursor. Double-clicking a file never transfers it. Moves require a new destination and reject symlinks. Each item is copied and compared byte for byte before source cleanup. Moves are not atomic. After an interruption check both folders.

- **Follows your Orca workspace:** when you switch workspaces in Orca, the panel jumps to that workspace's host and folder: a local workspace in the left pane, an SSH or Remote Orca Server workspace in the right pane. The workspace button (branch icon) next to Home opens the focused workspace's folder in that pane at any time, switching to its host if needed; its arrow menu has "Open automatically on workspace change", which turns the jumping on or off per pane.
- **Bookmarks per host:** the star in each pane header lists the active workspace's folder, your bookmarks for that host and your saved folder syncs; "Bookmark folder" is also in the context menu.
- **Folder sync with preview:** "Sync folders" compares the two panes' folders by size and modification time and shows what is new, changed or only on the target before anything moves. Copies keep the source's modification time, and whatever changed after the preview is neither overwritten nor deleted. Transfers run through the normal queue; deleting files that exist only on the target is off until you turn it on. Syncs can be saved and rerun from the bookmarks.
- **Open terminal here:** opens a terminal in Orca's focused workspace, over SSH directly in the folder you are looking at.
- **Hand to an agent:** starts an Orca agent in the focused workspace with a task about a file, with its last lines in the prompt, the whole file as a private local copy outside the workspace, or just host and path. For an agent on a Remote Orca Server, the last lines go into a private file there, not into the prompt.
- **Local ⇄ Remote and Remote A ⇄ Remote B (multi-session):**
  - Opens in **`Local × Remote`** by default; hover over the header of either pane (`LOCAL ⌄` or `REMOTE ⌄`) to switch its source to any other server and transfer files directly **between two remote servers** (SSH, Remote Orca Server via VPN/tunnel or manual, in either direction).
  - **Remote ⇄ Remote** transfers stream directly in memory (64 KB blocks) without temporary files on the local disk, while keeping **exact pause/resume**, **visual diff** and **`.bak` backup**.
- **Automatic sync with Orca + Connections Manager:**
  - Hosts and Remote Orca Servers already connected in Orca are automatically ready (🟢) in SFTP Commander, with background sync (detects new hosts, reconnects and disconnects automatically).
  - Dedicated **SFTP Connections & Hosts manager (`🖥️`)** and **Quick Hub (`⚡` / status bar)** with an always-pinned top bar, live status (🟢 connected · 🟡 reconnecting · 🔴 disconnected) and `Left`/`Right` indicators for the hosts in use.
- **Smart responsive layout (Tabs ↔ Menu ↔ Split):**
  - **Split mode (`>= 520px`, Electerm style):** side-by-side panes with a resizable divider, **synchronized navigation (`🔗 Sync`)**, drag and drop between panes, **drag straight from the macOS Finder** to upload, and a one-line transfer strip with overall progress that opens into the full list (it opens by itself when a transfer fails).
  - **Tabs mode (`< 520px` or manual):** `Local` | `Remote` | `Transfers` with a dynamic status badge; below `370px` the tabs turn into a compact dropdown menu.
- **Full session persistence:** remembers each pane's host and folder (two panes on the same host keep their own), layout, divider and `Sync` state when you leave and return to the panel.
- **Maximum overwrite safety:** automatic conflict detection for uploads, downloads and remote-to-remote transfers with the **destination server explicitly highlighted** (even when the paths are identical), **line-by-line visual diff**, and the options **Create a `.bak` backup before replacing**, **Rename and keep both** or **Skip conflicting files**.
- **Complete transfer queue:** pause, start/resume from the exact byte (`.orca-sftp.part`), stop/cancel, priority (high, normal, low), reordering (top, up, down), speed, ETA and an item in Orca's status bar. SFTP reports file times in whole seconds: a file on a server that another program replaces during a transfer, or while it is paused, with one of the same size and time cannot be told apart.
- **Recursive search in subfolders:** finds files in deep directories both locally and remotely (`find`) and opens them straight in the editor or preview.
- **Live log viewer (`tail -f`):** follow remote or local logs as they stream, with a real-time filter, scroll pause and line wrapping.
- **Quick editor + Markdown and image preview:** edit `.md`, `.txt`, `.srt`, `.json`, `.yml`, `.env` and code right in the panel (`⌘S` / `⌘F`), toggle **Edit ↔ Preview** for Markdown files, and view images (`.png`, `.jpg`, `.svg`, `.webp`, `.gif`) with zoom without downloading them.
- **Context menu (right click):** upload/download (normal or priority), edit, view image, `tail -f`, compress (`.zip` / `.tar.gz` on the server or locally), extract (`.zip`, `.tar.gz`, `.tgz`, `.tar`, `.tar.bz2`, `.tar.xz`, `.gz`, `.7z`, `.rar`; compressing and extracting run without a time limit and can be cancelled), new folder, new file, rename, copy path, `chmod` and delete with confirmation.
- **Languages:** the panel, messages and notifications follow Orca's interface language — English, Português (Brasil), Español and Deutsch; any other language falls back to English. Command and setting names in Orca's settings stay in English, since Orca does not translate plugin manifests.

## Agent control (local CLI)

Agents on the computer where Orca Desktop runs can point one or both panes at a folder with `scripts/sftp-commander-ctl.mjs` (plain Node.js, no dependencies; it is in the plugin folder):

```bash
node scripts/sftp-commander-ctl.mjs hosts --json        # exact host ids
node scripts/sftp-commander-ctl.mjs get --json          # where the panes are
node scripts/sftp-commander-ctl.mjs set --left-host local --left ./build \
  --right-host "$HOST_ID" --right /var/www/app --open --json
```

- `--*-host` is `local` or an exact host id from `hosts`; left out, the pane keeps its host. Names and partial ids are refused.
- Every folder must exist and be a folder; it is resolved to its real path. If one pane's target is refused, neither pane moves, and no pane ever falls back to a home folder.
- `--open` also shows the panel (`orca plugin open <publisher>.sftp-commander`; the key is looked up in `orca plugin list`, or pass `--plugin-key`).
- The CLI talks to the plugin over a private Unix socket (`$XDG_RUNTIME_DIR/sftp-commander/control.sock`, else `~/.config/sftp-commander/control.sock`; folder `0700`, socket `0600`; `SFTP_COMMANDER_SOCKET` overrides the path; its folder must be yours with mode `0700`). There is no TCP port.
- Agents on another host, such as a paired Orca server, cannot reach that socket; the CLI fails there with `no_control_socket`. They use a link instead:

## Links from an agent's chat

An agent on any host Orca can chat on, including a paired Orca server, can give you a link such as "Open the logs in SFTP Commander". Click it and SFTP Commander opens that host and folder with the files already marked. The link only navigates and marks: it never copies, moves or deletes anything, and if the folder or a file is missing, no pane moves and the tab says why.

Agents need to know the format, so each computer or server your agents run on needs the guide once:

- **In SFTP Commander:** open the SFTP hub (⚡ at the top of the panel), choose "Agent links" and turn them on for this computer or a connected host; no terminal is needed. When you hand a file to an agent, the dialog offers it for that agent's host. The guide goes into `~/.agents/skills` and into the skill folders of agents that use their own, such as Claude Code. A file you changed there is never overwritten or removed, and unchanged ones are kept up to date after a plugin update.
- **In a terminal** on that host:

```bash
npx skills add iret77/sftp-commander -g
```

The guide is one file, [`skills/sftp-commander-link/SKILL.md`](skills/sftp-commander-link/SKILL.md); you can also paste it into the instructions your agents already read.

- The link points to a small `.sftpcmd` file on the agent's host, which Orca opens in a tab with SFTP Commander. Orca lets no plugin close a tab, so agents reuse one file per chat: there is one tab, and older links in that chat show the newest folder.
- A new link opens its folder once, when you click it or its tab comes to the front. After that, and when you only return to the workspace, the panes stay where they are; "Show in SFTP Commander" in the tab opens the folder.
- After Orca starts, its window reloads or the plugin is updated, SFTP Commander cannot tell a click from a tab Orca restored. In a workspace that had links before, the first new link then waits for that button; from then on a click is enough again. The same can happen if you click a new link within ten seconds of leaving its tab.
- Orca ignores `sftpcommander://` links in the chat, so a file is needed.

## Development and validation

```bash
npm install
npm run build
npm run typecheck
orca plugin test . --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
```

Translations live in `src/shared/i18n/locales/<locale>/`; English (`en`) is the source catalog, and every other locale must define the same keys and placeholders (checked by the type checker and `tests/i18n.test.ts`). To add a language, copy the `en` folder, translate it and register the locale in `src/shared/i18n/index.ts`.

## Credits

SFTP Commander started as a fork of [SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) by [Hygor Fragas](https://github.com/hygorfragas), released under the MIT License. His work is the foundation of this plugin. Many thanks for building it and sharing it as open source.

The first changes made here were:
- localization (English, Português (Brasil), Español, Deutsch);
- security fixes: host-key verification, and protection against server-supplied file names writing outside the download folder;
- data-loss fixes: rename, new file, backups, editor saves, transfer queue;
- confirmation before extracting or compressing over existing files, and cancellable archive jobs;
- respect for your `~/.ssh/config` host-key and user settings.

These changes were contributed back as pull requests ([#1–#11](https://github.com/hygorfragas/sftp-bridge/pulls?q=is%3Apr+is%3Amerged)) and are part of [SFTP Bridge 0.4.0](https://github.com/hygorfragas/sftp-bridge/releases/tag/v0.4.0). The two projects have developed independently since. Commander controls, workspace following, bookmarks and folder sync were added in SFTP Commander.

## License

MIT — see [LICENSE](./LICENSE). Original work © Hygor Fragas and the SFTP Bridge contributors.
