# An Antigravity seat in an OpenRig rig

How the fork's fleet runs one seat on the Antigravity CLI (`agy`), and how to set it up again. The seat was first
added on 2026-12-11 as `dev-scout@workshop`, on agy 1.5.28 and an Antigravity sign-in.

It builds on upstream's example in `docs/reference/community-harness-examples/agy/`. Read
`docs/reference/community-harness-presets.md` ("An example: agy") first. This folder holds only what differs.

## What is here

| File | What it is |
|---|---|
| `openrig-agy-launch` | Upstream's launcher with one change: the first message goes to agy as its own starting prompt |
| `agy-plain.yaml` | The preset the seat runs: agy's own terminal UI |
| `agy.yaml` | The runner preset (`agy acp`), kept as the alternative |
| `runner-allow-all.patch` | A patch to upstream's `openrig-agy-runner.mjs` that adds `--allow-all` |
| `scout.member.yaml` | The member fragment for `rig add` |

## Which preset

| | `agy-plain` (in use) | `agy` (runner) |
|---|---|---|
| What the tile shows | agy's own interface | The runner's log of agy's protocol output |
| Idle and working status | Read from the screen; can read working at rest | Reported by the runner |
| Model in `rig ps` | Unknown | Reported |
| Permission requests | None with `--dangerously-skip-permissions` | Sent to OpenRig's default person, or permitted locally with `--allow-all` |

The seat uses `agy-plain` because the person watching the tile wanted agy's own interface. Both presets were run on a
sign-in, with no API key.

## Set it up

1. **Install agy in WSL:**
   `curl -fsSL https://antigravity.google/cli/install.sh -o install.sh && bash install.sh -d ~/.local/bin`
   The installer appends a `PATH` line to `~/.bashrc`.
2. **Make the seat's own agy home,** a HOME-style folder such as `~/agy-seats/<rig>`. One home serves one seat.
3. **Sign in, at a terminal:** `HOME=~/agy-seats/<rig> ~/.local/bin/agy`. Choose Google OAuth. With no browser opener,
   agy prints a URL to open elsewhere and asks for the code. Look at the data-sharing checkbox on the terms screen
   before accepting. Quit with `/exit`, not `/logout`.
   - The sign-in is saved to a file in the agy home. No system keyring is needed.
4. **Trust the seat's working folder.** Add the seat's `cwd` to `trustedWorkspaces` in
   `<agy-home>/.gemini/antigravity-cli/settings.json`. Without it, agy stops at its folder-trust screen and the seat
   never starts its first turn.
5. **Install the launcher:** copy `openrig-agy-launch` to a folder on the seat's `PATH` and make it executable.
6. **Install the preset:** copy `agy-plain.yaml` to `$OPENRIG_HOME/community-harnesses/` and replace each
   `/path/to/...`. Check it with `rig community-harness list`.
7. **Add the seat:** `rig add <rig> <pod> scout.member.yaml --rig-root <the rig's folder>`. Without `--rig-root`, a
   `local:` agent reference resolves against the CLI's install folder and fails.

For the runner preset, copy upstream's `openrig-agy-runner.mjs`, apply `runner-allow-all.patch` to the copy, and
install `agy.yaml` the same way.

## What went wrong the first time

- **The first message was never sent** (`agy-plain`, agy 1.5.28). OpenRig pasted its opening briefing and pressed
  Enter before agy accepted it, so the text stayed in the input box. The launcher now passes `OPENRIG_FIRST_INPUT`
  to agy with `--prompt-interactive`, and the preset declares `first_input: true`. Checked on one fresh launch.
  Later sends were not affected: a short and a 60-line `rig send` both submitted.
- **The runner seat stopped at every command.** agy asks before each shell command, and the runner sends each request
  to the registered person. `--allow-all` answers with agy's allow-once option and asks no one, which matches a rig
  whose permission policy is `builtin:yolo`.
- **`rig seat set-runtime` from `agy` to `agy-plain` timed out** waiting for the successor to confirm the handover.
  Removing the member and adding it again with the other runtime worked.

## Limits

- Neither preset is a Google-supported integration, and OpenRig does not test them.
- The seat gets OpenRig's identity briefing and none of the rig's startup files, skills or culture file. Give it a
  short role brief by `rig send`.
- A seat cannot `rig send` to a seat attached from an outside program. It answers such a seat by queue row.
- A fresh `agy-plain` launch spends one small headless model turn to learn its conversation id.
- `rig seat stop` reports that native execution may remain. Check for a leftover `agy` process after a stop.
- A seat shown in two terminal panes takes the size of one of them. Fit it to the larger pane.
