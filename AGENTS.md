# Notes for coding agents

If you are a coding agent (Claude Code, Cursor, and the like) installing nexus
for a user, follow these steps.

## Installing

Run the installer, or the manual steps in the README. It clones, builds, and
puts the `nexus` command on PATH. It does not connect nexus to any project.

```sh
curl -fsSL https://raw.githubusercontent.com/jontiritilli/nexus/main/install.sh | sh
```

While the repo is private, fetch the script with the user's GitHub access first:
`gh repo clone jontiritilli/nexus ~/nexus && ~/nexus/install.sh`.

## After installing: ask before connecting

Connecting nexus to a project starts a server process on the user's machine, so
ask first. After the install finishes, ask the user:

> Do you want me to enable nexus in this project?

If yes, run this from the project's directory, then tell them to restart Claude
Code so the session picks up the server:

```sh
claude mcp add nexus --scope local -- nexus --mcp
```

Use `--scope user` instead of `--scope local` only if the user asks for nexus in
every project, not just this one.

If no, tell them they can connect it later by running that same `claude mcp add`
command from whichever project they want, then `/mcp` to confirm it connected.
Do not register it without an explicit yes.
