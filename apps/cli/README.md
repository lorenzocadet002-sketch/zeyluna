# Zeyluna CLI

Chat with your [Zeyluna](https://github.com/lorenzocadet002-sketch/zeyluna)
agents and delegate tasks from a terminal or script.

## Install

Requires Node.js 24 or later.

```sh
npm install --global @rakazo/cli
```

The package name is unchanged for now; it installs the `zeyluna` command, with
`rakazo` kept as an alias for the same command.

## Connect to Zeyluna

In Zeyluna, open **Settings → API keys** and create a key. Run `zeyluna login`
and enter your Zeyluna server URL and API key when prompted.

```sh
zeyluna login
zeyluna bots
```

## Chat and delegate tasks

Use an agent's exact name or the ID shown by `zeyluna bots`. The examples use
an agent named `Research`.

```sh
zeyluna chat Research "Summarize this week's release notes"
zeyluna task create Research "Compare these three vendors and report back"
zeyluna task get TASK_ID
zeyluna task wait TASK_ID
zeyluna task send TASK_ID "Include pricing in the comparison"
```

Replace `TASK_ID` with the ID printed by `zeyluna task create`. Add `--wait`
to `task create` or `task send` to wait in the same command. Add `--json` to
bot, chat, or task commands for machine-readable output. For scripts, set
`RAKAZO_URL` and `RAKAZO_API_KEY` to override the saved login; these variable
names are unchanged.

Run `zeyluna --help` for command options. See the
[Zeyluna API documentation](https://github.com/lorenzocadet002-sketch/zeyluna/blob/main/docs/bot-api.md)
for more on authentication, tasks, and callbacks.
