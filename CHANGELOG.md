# Changelog

## 1.1.2

### Removed
- The crosshair button in the title bar. The branch button in each pane and "Go to workspace" in the SFTP hub (⚡) open the focused workspace's folder.

### Changed
- New cover, six screenshots and a shorter description in the plugin directory; the README starts with what the plugin does and how to install it.
- Transfers keep the source's modification time, and a folder sync now also reports a file that is newer on the target. Files of equal size that an older version synced therefore count as changed once and are copied again.
- A folder sync writes and deletes only what the preview showed. An entry that changed since then, or a folder replaced by a link, is left alone and reported. The same folder reached through two profiles of one server or through a second mount is recognised, so a folder is never synced with itself.
- "Hand to an agent" on a Remote Orca Server puts the file's last lines into a private file on that server (deleted after 24 hours, also when Orca was restarted meanwhile) instead of the command line, where other users of this computer could read them.
- `SFTP_COMMANDER_SOCKET`: a folder that other users can access is refused; its permissions are no longer changed.

### Fixed
- The conflict dialog no longer prints "Destination" over the host name.
- Transfers: a write error the server reports only when closing the file fails the transfer instead of publishing a damaged file. Part files have a private name and are never written through a link. A paused transfer starts over when its source changed or its part file was replaced.
- A copy replaces an existing file only if you agreed to that in the conflict dialog: a file that appeared after the check is kept and the transfer reports it. On servers without an atomic replace, the old file is set aside first and put back if the replacement fails.
- Moving a folder from a server to Windows refuses entry names that Windows would read as a path, so nothing lands outside the target folder.
- Files dropped into the panel keep their modification time.
- Moving works for files in a folder reached through a link.
- Renaming and unpacking leave no moment in which a file created under the new name is overwritten, wherever the system allows that.
- Host keys: with `StrictHostKeyChecking yes`, a different key pinned for the IP address or a revoked key stops the connection. `RevokedHostKeys` is honoured, for key lists and binary revocation lists. Paths with spaces in the SSH configuration are found, and a host reached by its address is checked under the same names as with `ssh`.
- Hosts with a slow login no longer make commands or "Hand to an agent" time out, and shell traces no longer confuse cancelling.
- Panes: the newest request always wins when agents, links, workspace changes and your own clicks overlap; an error from a superseded one no longer appears. A session an agent opened stays when Orca connects or disconnects.
- A missing SSH key file is no longer reported as a missing folder.
- Long folder names in the path bar are shortened at the start, so their end stays readable; paths starting with `//` open correctly; screen readers announce the menu of hidden folders.
- After uploads, every folder that got a file is refreshed, also when the last upload failed. A failed transfer is visible at once in the opened transfer list.
- The drop highlight disappears when a drag ends outside the pane. Bookmarks keep spaces and trailing backslashes in paths.
- Linux: hosts and paired servers set up in Orca are found where Orca's command is installed only as `orca-ide`.
- Terminal commands work for host names that start with `-` and in zsh.

## 1.1.1

### Added
- "Hand to an agent" offers agent links when they are off on the host that agent runs on; one click turns them on there.

### Changed
- "Agent links" moved from the end of the host list to the SFTP hub (⚡), with an on/off switch for each host.

## 1.1.0

### Added
- Setting up links from an agent's chat no longer needs a terminal: "Set up" lists this computer and the connected hosts, and SFTP Commander puts the guide for agents into their skill folders there. A file you changed is never overwritten, unchanged ones are kept up to date after a plugin update, and the same place removes them. The panel offers it once; it stays available at the end of the host list.

### Fixed
- The label of a highlighted button stays readable while the pointer is on it.

## 1.0.0

### Added
- Links from an agent's chat: an agent, also on a paired Orca server, can give you a link that opens a folder of its host in SFTP Commander with files already marked. The link only navigates and marks, and a new one opens when you click it. After a restart of Orca the first new link in a workspace may wait for the button in its tab. `skills/sftp-commander-link/SKILL.md` teaches agents the format; see "Links from an agent's chat" in the README.

### Changed
- The workspace button (branch icon) replaces the "Follow workspace" checkbox. It opens the focused workspace's folder; its arrow menu holds "Open automatically on workspace change". Your setting is kept.
- Messages about a workspace that could not be opened no longer say "Not following" after a click.

### Fixed
- Workspaces on a paired Orca server are found: the workspace button, automatic opening, "Open terminal here" and "Hand to an agent" work for them.
- A workspace in the same folder on two hosts is no longer mistaken for the other one.
- Changing the workspace setting of one pane right after the panel opened no longer resets the other pane's.
- A folder an agent asked for that takes long to connect no longer replaces one asked for later, or a folder you opened yourself in the meantime.
- A remote folder that exists but cannot be listed is refused when an agent asks for it, instead of being reported as open.
- Marks an agent set no longer return after the same folder was opened again without marks.

## 0.9.4

### Fixed
- Folder paths use the UI font and compact slash separators. When space runs out, the leading folders stay accessible in the ellipsis menu.

## 0.9.3

### Fixed
- Updated the marketplace cover and screenshot to show the current icon, command bar and transfer queue.

## 0.9.2

### Changed
- File actions now use the clickable command bar or `/` followed by a letter. Function keys pass through to the host.

## 0.9.1

### Changed
- The new add-on icon shows two folders and arrows for transfers in both directions.

## 0.9.0

### Added
- Commander keyboard controls and a clickable action bar for preview, edit, copy, move, new folder and delete. Press `/` then the letter shown on the bar. The cursor and marked entries are independent. Type to filter, Tab between panes and navigate with breadcrumbs and folder history.
- Moves through the transfer queue verify file contents before removing originals. Moves require fresh targets and refuse symbolic links.

### Changed
- New sessions start with two panes from 520 px. Saved layouts still take precedence. The active pane, host names and destination are easier to identify. Below 370 px a compact selector replaces tabs.
- Double-click opens a file or shows its details. Copy and move commands show the source and destination, and delete confirmation lists the host and full paths.

### Fixed
- Context menus fit the available panel size and scroll when necessary.

## 0.8.1

### Fixed
- **Copy path:** "Copy path" in the context menu put nothing on the clipboard. Orca refuses the clipboard permission to plugin panels, so the browser Clipboard API always failed, and silently. The panel now copies inside the click itself, which needs no permission, and shows an error notice if copying still fails.

## 0.8.0

### Added
- **Go to workspace button:** next to Home in every pane, a branch button opens the folder of Orca's focused workspace, whenever you like and whether Follow is on or off. A workspace on another host switches the pane to that host first, connecting it if needed; the tooltip names the workspace. Without a workspace in focus, or for one on a host the plugin does not know, the pane stays and a short notice says why.

### Fixed
- **Follow status for a workspace Orca has not listed yet:** the status line says so instead of claiming the workspace lies on an unknown host.
- **Follow workspace on a Remote Orca Server:** a workspace on a paired Orca server is found again. Orca names it in the focused-workspace context by its plain worktree id while `workspace.list` uses an `identity:` id, so the plugin wrongly reported "a host SFTP Commander does not know", never followed it, and showed "no workspace here" in its pane. The workspace is now matched by its folder (and project). The same lookup fixes "Open terminal here", which treated such a workspace as local, and the agent handoff, which listed it twice and did not refuse a local copy for it.
- **Missing saved folder at start:** when the folder a pane showed last no longer exists (for example a removed worktree), the pane opens the home folder instead and a notice names the folder, rather than an empty pane with the bare error "No such file". This also applies to bookmarks and workspace folders opened on connect. A folder that does not exist is reported as "Folder does not exist: <path>" in every language.
- **Follow checkbox in a narrow pane:** the checkbox keeps a short label ("Follow") instead of appearing as an unlabelled tick next to "no workspace here"; a narrow header drops the "no workspace here" notice first.

## 0.7.0

### Added
- **Agent-driven pane navigation (#21):** Orca agents on the same desktop host can now set the directory (and optionally host) of the left pane, right pane, or both via `panes.navigate` and the local CLI helper `scripts/sftp-commander-ctl.mjs` (`hosts`, `get`, `set`, `--open`) over a private user-only Unix domain socket (`0700`/`0600`, no TCP port). Targets are strictly pre-validated atomically (exact host ID, existing directory, canonical path, no silent fallback to home), persisted per pane with a monotonic revision so two panes on the same host keep independent folders and stale listings, bootstrap, or workspace-follow replays cannot overwrite newer navigations.

### Changed
- **Calmer upload and transfer UI (#20):** split mode now shows a compact one-line bottom transfer strip by default (auto-expanding the drawer only on new errors without stealing focus), replaces error red on active transfers with blue (`--primary`), uses a single-row status-filtered drawer toolbar and compact two-line transfer rows with a keyboard-accessible `⋯` menu for priority and ordering, groups completed transfers under a collapsible summary row, moves the selection transfer action into a responsive pane footer, and surfaces live progress and cancellation for Finder chunked uploads.

### Fixed
- **Queue clear & folder sync safety (#20, #17):** clearing completed transfers no longer drops resumable cancelled transfers, and folder sync tracks its transfer outcomes independently so clearing completed items never causes pending target-only deletions to be skipped.

## 0.6.0

### Added
- **Follow workspace:** when Orca's focused workspace changes, the panel switches to that workspace's host and folder (local workspaces in the left pane, SSH and Remote Orca Server workspaces in the right pane). A "Follow workspace" checkbox per pane, on by default.
- **Bookmarks per host:** a star in each pane header lists the active workspace's folder, the host's bookmarks and saved folder syncs; "Bookmark folder" in the context menu.
- **Folder sync with preview:** compares the two panes' folders by size and modification time, shows new, changed and target-only files first, then transfers through the normal queue (pause, resume, `.bak`). Deleting target-only files is off until turned on and runs only after every transfer succeeded, inside the target folder. Syncs can be saved and rerun.
- **Open terminal here:** a terminal in Orca's focused workspace, over SSH directly in the shown folder.
- **Hand to an agent:** starts an Orca agent in the focused workspace with a task about a file: its last lines in the prompt (Orca allows up to 4,096 characters), the whole file as a private local copy outside any workspace (removed after 24 h or when the plugin stops), or host and path only.
- The plugin asks for three new permissions for these features: send to terminals, read agents and launch agents. Orca asks you to approve them after the update.

### Security
- `CheckHostIP yes` is honoured on the ssh2 path: the server's IP address is checked too, a different key for it is refused, and new hosts are recorded as `host,ip`, as OpenSSH does (#8).
- More host-key settings of a `~/.ssh/config` alias reach its other addresses (`RevokedHostKeys`, `KnownHostsCommand`, `CheckHostIP`), options are encoded the way OpenSSH parses them, and the hint for an unknown host records the key under the name the plugin checks (#11).

### Fixed
- A remote command (archive, search, `tail -f`) starts only after the plugin has its process ID, so cancelling it at any moment stops it; a server that never confirms the command ends the job after 30 s with a clear message instead of hanging (#10).
- Archives and extracted `.gz` files are published on the server without ever replacing an entry that appears meanwhile, also on file systems without hard links; cancelling removes only the job's own placeholder (#12).
- Local renames of folders and on volumes without hard links use an atomic no-replace rename where Linux and GNU coreutils provide one, never copying across file systems (#12).
- A transfer whose target could not be opened no longer leaves its source file open.
- Follow workspace: right after Orca starts, a focused workspace Orca has not listed yet is looked up again instead of being reported as on an unknown host.

## 0.5.3

### Changed
- New catalog description and a "Why SFTP Commander" section in the README, so the plugin is told apart from SFTP Bridge.
- The README is now available in all four languages of the plugin: English, Deutsch, Español and Português (Brasil).
- Continuous integration: every pull request runs the typecheck, the build (the committed bundles must match the sources), the manifest validation and the full test suite with the Orca CLI, plus the workflow linter.

## 0.5.2

### Security
- Host key settings that your `~/.ssh/config` sets only for a host's alias (`UserKnownHostsFile`, `GlobalKnownHostsFile`, `HostKeyAlias`, `HashKnownHosts`, `StrictHostKeyChecking`, also from `Match` blocks) now apply when the plugin connects to that host's direct or VPN address. Before, a key pinned only for the alias was not checked there, so a foreign key could be accepted as new and receive the password (#7).
  - The ssh2 path checks the key under the alias (as `ssh <alias>` would, by its HostName and Port or its HostKeyAlias) and under the address. A changed or revoked key under either is refused, so keys recorded by earlier versions for the address stay in force.
  - The OpenSSH path reaches the address through the alias with the alias's host key settings, the stricter `StrictHostKeyChecking` of alias and address, and the address's own port.
  - The message for an unknown host under `StrictHostKeyChecking yes` now suggests recording the key through the alias (#9).
- For a non-default port, a key listed under the plain host name (without `[host]:port`) is now accepted as OpenSSH does, and a key revoked there is treated as OpenSSH treats it (#5).
- Your SSH configuration is read anew for every connection attempt, so changes take effect without restarting Orca. Known-hosts paths that contain spaces are read correctly.

### Fixed
- Renaming, choosing a backup name, moving a finished archive into place and extracting a single `.gz` file in "keep existing" mode no longer replace a file that another program creates at the same moment, and a rename no longer loses a version an editor saves at the same moment. Where the file system supports hard links, the step is atomic; on other file systems and for folders the plugin checks and then renames, as before (#1).
- Cancelling a remote job while its command channel is still opening no longer leaves the command running on the server (#2).
- Tests: the BusyBox extract test reports "skipped" when BusyBox is missing and checks the command shape everywhere, the compress-cancel test catches a reintroduced fixed time limit, and the disconnect cleanup test no longer races (#3).
- `package-lock.json` carries the package's own name and version (#4).

## 0.5.1

### Security
- Extracting a tar archive with "keep existing" on a server whose `tar` is BusyBox could run commands from the archive: a member named like an option (for example `--to-command=…`) was read as a `tar` option. Member names now follow `--`, so they are always file names. Local and remote extraction were affected.
- With `UserKnownHostsFile none` in your SSH configuration, the ssh2 path ignored the global known_hosts files and used `~/.ssh/known_hosts` instead, so a key other than the one pinned in `GlobalKnownHostsFile` could be accepted as new and receive the password. Keys are now checked against the global files only, and an unknown host is refused under every `StrictHostKeyChecking` setting, as OpenSSH does when there is no user file to record it in.
- `HostKeyAlias` from your SSH configuration is now respected on the ssh2 path: host keys are looked up and recorded under the alias (without a port), as OpenSSH does.

## 0.5.0

First release as **SFTP Commander**, a continuation of [SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) by Hygor Fragas, with thanks for the groundwork. The code is that of 0.4.1, which equals the upstream PR chain hygorfragas/sftp-bridge#1–#11.

### Changed
- New name and plugin id: `sftp-commander` (published as `iret77.sftp-commander`). It installs next to SFTP Bridge, not over it; saved hosts and settings are not carried over.
- New icon, cover and screenshot.
- Temporary files during atomic saves are named `.<file>.<random>.sftp-commander.tmp`.
- README credits the original project; the LICENSE keeps the original copyright.

## 0.4.1

Brings the fork's main to exactly the code of the upstream PR chain hygorfragas/sftp-bridge#1 → #2 → #3 → #9 → #4 → #7 → #5 → #6 → #8 → #10 → #11. No behaviour changes for users beyond 0.4.0.

### Fixed
- The SFTP request guard now lives in its own module (`src/worker/sftp-request-guard.ts`) and has unit tests.
- Two transfer tests ("pauses mid-download", "streams Remote A -> Remote B") now pause deterministically instead of racing the clock. They used to fail under host load.
- Tests that open SSH connections run with an isolated HOME and a stand-in `ssh` on PATH, so they never touch the real `~/.ssh`.

## 0.4.0

Fork release combining the changes offered upstream in hygorfragas/sftp-bridge#1 to #11.

### Added
- Localization: English, Português (Brasil), Español and Deutsch, following Orca's UI language (#1).
- Archive operations run as cancellable jobs without fixed time limits, with a progress bar and a Cancel action (#10).
- Extracting and compressing ask before overwriting existing files: extract into a new subfolder, keep existing, overwrite or cancel; use another archive name, replace or cancel (#8).

### Fixed
- Security: file names sent by the server can no longer write outside the download target (#2).
- Security: SSH host keys are verified on the ssh2 path. There is no silent fallback after a host-key failure, and the password goes only to real password prompts (#3).
- Your `StrictHostKeyChecking`, `HashKnownHosts` and known_hosts files from `~/.ssh/config` are respected, and usernames are never guessed (no more `root@host` attempts) (#9).
- Rename, new file and backups never overwrite existing files without confirmation (#4).
- Transfer queue:
  - no zero-filled files after cancel and restart, and no double runs after pause and resume;
  - files that grew since the listing are no longer cut off;
  - no endless hang after a disconnect;
  - no worker crash on EPIPE (#7).
- Quick editor:
  - no lost typing during a save, CRLF is kept, and non-UTF-8 files open read-only;
  - saves are atomic and keep permissions (#5).
- Actions after switching a pane's host can no longer hit the wrong server. Finder drops go through the conflict check, and the live tail stops with the panel (#6).
- Stopping the live log viewer also ends `tail -F` on the remote host (#11).
- Integration of the above:
  - the SFTP request guard covers `setstat` and the OpenSSH rename/fsync extensions, and passes their "not supported" errors through;
  - a host-key rejection can no longer race into the ssh2 fallback;
  - tests never touch the real `~/.ssh`.
