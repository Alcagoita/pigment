<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <img src="assets/hero-light.svg" width="100%" alt="Pigment, a Claude Code mod: how much paint went into each stroke. What your AI work costs, beside the chat. An example of the Your work pane: this prompt, this task, this session, and Optimize now.">
</picture>

<p>
  <img src="https://img.shields.io/badge/Claude%20Code-mod-b87524" alt="A Claude Code mod">
  <img src="https://img.shields.io/badge/Codex-plugin-6b675e" alt="A Codex plugin">
  <img src="https://img.shields.io/badge/licence-CC0-6b675e" alt="CC0">
  <img src="https://img.shields.io/badge/stores-numbers%20only-e8a86a" alt="Stores numbers only">
  <a href="https://github.com/Alcagoita/brush-frame"><img src="https://img.shields.io/badge/companion%20to-Brush%20Frame-5ba87a" alt="Companion to Brush Frame"></a>
</p>

What your AI work costs, beside the chat: each prompt, each task, each session — and for whoever runs the sprint, the sprint by task and who is working now. A Claude Code mod, and a Codex plugin for the same numbers.

When a conversation gets long or each prompt starts costing much more than at the start, Pigment suggests a fresh start: **Optimize now** writes a short summary of the work in progress to `.claude/handoffs/` and copies a two-line note pointing to it: open a new session, paste, and it carries on from there. It never replaces compacting; it's a calmer, separate option.

Costs are local estimates at list price, as `/cost` shows them. On a subscription they are what the work would cost, not what you pay.

## Install

In Claude Code:

```
/plugin install pigment --marketplace Alcagoita/pigment
```

Answer `y` to add the marketplace, then pick a scope. The pane opens on the side; `/pigment` reopens it.

Pigment needs Claude Code 2.1.330 or later. An older one stops the install with `Unrecognized key: "options"`; run `claude update` and install again. The desktop app is usually ahead of the terminal's `claude`, so check with `claude --version`.

### In Codex

For Codex in the ChatGPT desktop app, the same steps on a Mac, Windows and Linux:

1. Open **Plugins**, press **Add** and choose **Add a marketplace**. In **Source**, write `Alcagoita/pigment`.
2. Find **Pigment** in that marketplace and install it.
3. Quit ChatGPT and open it again.
4. Approve Pigment's hooks in **Settings**, under **Hooks**. Codex runs nothing of Pigment's until you do, and asks again after an update.

If you use the `codex` command, the first two are `codex plugin marketplace add Alcagoita/pigment` and `codex plugin add pigment@pigment`.

What each system needs:

| | |
|---|---|
| **Mac** | Nothing else |
| **Windows** | [Git for Windows](https://git-scm.com/downloads/win), if you don't have Git yet |
| **Linux** | Git, and `wl-clipboard` or `xclip` for the buttons that copy: `sudo apt install git wl-clipboard`. Choosing a shared folder uses `zenity` or `kdialog`, which most desktops bring |

Then open **Pigment** beside a chat. Pigment runs on the Node.js the app brings. With the `codex` command alone, without the app, it needs [Node.js](https://nodejs.org) 22.18 or later.

The first time in a project it asks where to keep the numbers: **Just on this computer**, **In a shared folder** or **In my cloud**, the same choice as in Claude Code. In a project that already has a team server, copy the team key and press **Use the key I copied**.

It has everything the Claude Code version has: both views, the reports, Jira, the team server and its settings. The numbers join the project's own, in the same files or team server and on the same tasks, whichever tool the work was done in, so a manager sees the whole sprint from either one. What is different in Codex:

- **The view** is one per person, Developer or Manager, in **Settings** at the end of the panel, with your name and the rest. `$pigment manager` or `$pigment developer` in the chat changes it for that chat only.
- **Reports** are buttons in The sprint. For any other sprint or month, write `$pigment sprint 23`, `$pigment sprint 23 people` or `$pigment month november` in the chat.
- **Jira** is the connection you are signed in to in Codex, with nothing to set.
- **Costs** are worked out from each request's tokens and [OpenAI's list prices](https://developers.openai.com/api/docs/pricing), kept in `plugin/codex/prices.json`, at Standard speed: Codex doesn't say when a chat used Fast mode, so that costs more than shown. A model that isn't on the list counts as $0.00, and the panel says so.
- **Two chats in one folder** share its branch. When Pigment can't tell whose task it is, the panel asks, with a button.
- **Keys and tokens** are read from your clipboard when you press the button, so they never go through the chat.
- **There is no status line** in Codex: the chat's total is in the panel.

## Two views

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/views-dark.svg">
  <img src="assets/views-light.svg" width="100%" alt="Pigment's two views with example numbers. Your work, for a developer: this prompt, this task, this session, Optimize now. The sprint, for a manager: the team working now, the sprint so far, a task close to its estimate, and every task in development with its time.">
</picture>

The default for new sessions is in `/config`, under Pigment (**View**). `/pigment manager` or `/pigment developer` switches the session you type it in, and only that one: a manager can code in one session and watch the sprint in another.

**Your work** (developer)
- **This prompt** — what the last prompt cost, tokens written and read from memory
- **This task · KAN-55** — every session on that ticket together, with its prompts; once the task reaches Testing, split into **To build it** and **In Testing**
- **This session** — the running total, and how long the conversation has grown
- **Earlier prompts** — newest first
- **Log your time** — when your task reaches **Testing** in Jira (or Done), Pigment offers: *"KAN-55 is in Testing. Log the 5h 10m you worked on it in Jira?"* Press **Log it in Jira** and it adds a worklog; press **Not now** and nothing is sent. Only your own worked time, never logged twice: review fixes after logging get their own offer for the extra time. The offer stays after you switch back to `develop`, until you start the next task, so time on a finished task can still be logged. Uses your Jira connection (below); the status is a setting (**Log time at status**).

**The sprint** (manager)
- **The team now** — under the manager's figure, a small developer figure for each person working right now, with their name and task. Someone who stops for ten minutes or closes the session leaves the row.
  Under the figures, with Jira, each task in development that I haven't heard from in an hour (weekends don't count): *"KAN-345 is in development with Ana, and I haven't heard from it in 3h."* Assigned work with no numbers usually means Pigment isn't running there, or the work is on hold. When some tasks are heard from and others aren't, it says how many first (*"I'm hearing from 3 of the 5 tasks in development. 2 have gone quiet:"*). When none is, at night or in a team meeting, it's one line instead of a row per task: *"None of the 5 tasks in development has sent me anything for over an hour."*
- **Sprint 22 so far** — the total, from Jira's open sprint
- **Worth a look** — a task close to its estimate or past it (*"KAN-045 has used 5h of its 6h."*), and sessions that have gone quiet (*"Ana's session on KAN-045 has been quiet for 1h 20m."*). A quiet session can mean someone is stuck, waiting on an answer, or simply away; it's a reason to ask, not to judge.
- **In development** — every task in an in-progress status, with its time so far (`KAN-045 · 5h of 6h`, `KAN-96 · 2h`); the ones worth a look come first
- **By task** — each ticket in the sprint with its cost and time; spending on branches without a ticket shows as "No ticket"
- **Working now** — each session active in the last ten minutes, with its person, task and running cost
- **Models** — every prompt keeps the model that answered it. **Your work** names it under This prompt and shows the task's models by share of cost ("Opus 5.5 80% · Sonnet 5.5 20%"); **The sprint** shows them under each task, and each person working now with their current model. A subagent's cost is counted with the prompt that started it, under the main conversation's model.
- **Reports, whenever you want them** — `/pigment sprint 23` opens that sprint's report in your browser, open or closed, today or months later. `/pigment sprint` is the one running now, `/pigment sprint last` the one before. The sprint view has the same as buttons, under **Reports**, and when Jira's open sprint ends Pigment writes its report by itself.
  - The page says what the sprint cost, how much of it went to its tasks and how much to work outside them, what wasn't finished, what's worth a look, how it compares with the sprints before it, and every task and day behind those numbers. Press a line, a day or a group to see its tasks; copy a summary, download a CSV or save a PDF. It's one file, `.pigment/sprints/sprint-23.html`, that works offline, next to a plain `sprint-23.md`.
  - **Every prompt counts on the day it was sent**, so a closed report doesn't change. Work with no ticket, or on another sprint's task, is money spent too: it counts in the sprint that was running.
  - **By person** — `/pigment sprint 23 people` shows each person's tasks, what they finished, cost, tokens and time, in name order. The report itself carries no names, so it can be forwarded; this page is saved only on your computer, in `~/.pigment/reports/`.
  - **Evolution** — `/pigment evolution` puts the team's last sprints side by side, six at most: what a typical finished task cost, tasks finished per day, where the cost went and what moved. `/pigment evolution people` is one page for every developer: how many tasks each finished in each sprint, and a tab per developer with their own evolution. Like the pages above, the team's carries no names and the one with names stays on your computer. Only sprints Pigment counted from their first day are compared. A finished task with no cost counted on it can't be credited to anyone, so it has its own row.
  - **No sprints?** `/pigment month` does the same for a calendar month: what it cost, what finished, what's in development now and since when. `/pigment month november` and `/pigment month november people` work too. There's no cycle time: Jira doesn't always say when a finished task was started, and Pigment doesn't guess.

**Time is worked time**, not the clock on the wall: each prompt's turn, plus the reading and thinking before it when the gap is under 15 minutes. Longer pauses, nights and weekends don't count. Every person's sessions on a ticket add up.

**Jira, with nothing to set up.** If Claude Code already has the Atlassian connector signed in (the one `/mcp` lists, however it's named), Pigment uses it: it finds your site, takes the project from the branch's ticket (`KAN-55-…` → `KAN`), reads the open sprint and logs time through it. No token, no settings. The connector's own sign-in is what's used; a worklog is only ever added when you press **Log it in Jira**. A task in development started when it entered that status in Jira. The Jira settings in `/config` are only for someone without the connector.

With Jira, done is when the ticket was resolved and the time it was given is its original estimate; a task is worth a look at 80% of it. Without Jira, the list shows tasks worked on in the last three days.

A session is **quiet** when it's still open but nothing has happened for 45 minutes. Sessions that close say so, so they're never mistaken for quiet ones; after 12 hours of silence a session is left alone.

The ticket comes from the branch name: `KAN-55-invite-link` → KAN-55, `12-invite` → #12. A team that names branches after tickets needs nothing else.

Sessions that share one folder share its branch, so each keeps its own task: the branch it started on, or one it moved to itself (Pigment compares the branch before and after each of the session's own git commands). A session that starts while another session open in the folder moved the branch there takes no task, and says so; `git switch <that branch>` in it says it's on that task too. Each session in its own worktree avoids the question altogether.

## Where the numbers live

The first time Pigment runs in a project, it asks: **"Where should I keep the numbers?"**

- **In your cloud** — a small server on your own account. Safe if a computer goes, and a team sees the sprint together, with who is working right now.
- **In a shared folder** — for a team with nothing to set up: a folder you already share on OneDrive, Google Drive, Dropbox or a network drive. No server, no account, no key.
- **Just on this computer** — a file per person and month in the project's `.pigment/` folder (`.pigment/ana-2026-11.jsonl`), kept out of git. Nothing leaves your machine. It isn't backed up.

Until you choose, Pigment keeps counting and holds the numbers until they have a place, so nothing is lost. The choice is written to `.pigment/config.json` in the project — never a key, only where the numbers go — so everyone who opens the project finds the same answer.

Only numbers are ever stored: the ticket, the session, a display name, cost and token counts, and whether the task was already in Testing. Never prompts, answers or code.

## A shared folder, step by step

1. One person presses **In a shared folder**, then **Choose the folder**, and picks a folder the team already shares. Pigment makes one for the project inside it, such as `pigment-app-0a1b`, and writes that name to `.pigment/config.json`. The path stays on that computer, because it's different on each.
2. `.pigment/config.json` goes into the repository. The sprint view has a request to copy for that.
3. Everyone else opens the project, and Pigment asks once: **"Where is your team's shared folder?"** They pick the same folder on their computer.

Good to know:

- Whoever can open the folder can read the numbers, with each person's name. To keep them from some people, use your cloud.
- What others did shows once their prompt has finished and the folder has synced, so it's a little behind.
- When the folder isn't there (the drive is off, its app isn't running), Pigment keeps counting and adds it all when it's back.
- Each computer writes only its own files, so a sync never has two versions to settle. Leave the folder's name and its `pigment.json` as they are: that's how Pigment knows it. The folder can move: choose it again with `/pigment folder` in Claude Code, or in **Settings** in Codex.
- Everyone needs Pigment 0.25.0 or later: an older one doesn't know this choice and asks where to keep the numbers again.

## Solo setup

Install, open your project, and answer the question. That's all. Choose the cloud later whenever you like; whatever was counted locally is sent once the server is set.

## Manager setup (a team in your cloud, once)

Whoever sets up the project does this once.

1. Install Pigment and set **View** to `manager` in `/config`.
2. Open the project. When Pigment asks where to keep the numbers, choose **In my cloud**, then **Set it up**. A browser window opens: log in to Cloudflare, or create a free account (the free plan is enough). That's all you do. Pigment creates the database, the team key and the server, and writes `.pigment/config.json` and the project's `.claude/settings.json` (Pigment's marketplace, enabled for the project). The key is saved to a private file on your computer (`~/.pigment/keys/…`) and never shown. It needs Node.js on the computer.

   The same setup runs from a terminal too, from a clone of this repository:
   ```bash
   node plugin/server/setup.mjs --project /path/to/your/project
   ```
3. Get `.pigment/` and `.claude/settings.json` into the repository. Until they're on a branch your team pulls, the sprint view shows **Your team can't use Pigment yet**, with a request to copy and paste to Claude: it commits them the way your project does things (branches, tickets, pull requests). From then on, **everyone who opens the project in Claude Code is offered Pigment**, and anyone who said no sees a one-line reminder when a session starts.
4. Nothing to do for the key on this computer: Pigment finds the one the setup saved and connects by itself. For the sprint list, nothing either if Claude Code has the Atlassian connector signed in; otherwise add the Jira site, project key, email and API token in `/config` under Pigment.
5. Share the team key with each developer privately: **Copy the team key** in the sprint view copies it without showing it, for a password manager or a direct message. Never the repository or a public channel.

**Updating the team server.** When a Pigment release adds something to the server (0.20.0 counts by day, which the reports need; 0.22.0 keeps the In Testing part of each task), press **Update the server** in Pigment's panel (it shows when a report finds the server out of date), or run the setup line again from an up-to-date clone: `node plugin/server/setup.mjs --project /path/to/your/project`. It keeps the database and the team key the server has, from whichever computer it runs, and deploys the new server. Until then, the reports say the server needs an update.

## Developer setup (joining a team)

The project already has Pigment configured (`.pigment/config.json` is in the repository).

1. Open the project in Claude Code and trust the folder. Claude Code offers to install Pigment, because the project asks for it — say yes. (Or install it with the line above.)
2. Pigment starts by itself, finds the team's server and shows **Developer setup**.
3. Paste the team key whoever set up the project gave you into the box in the pane and press **Connect**. Pigment checks it with the server and keeps it on your computer only (`~/.pigment/keys/`, in your own user folder). You appear in the sprint under the name in your git settings (`git config user.name`); set **Your name** in `/config` under Pigment to use another.

That's all. Until the key is in, Pigment counts on your computer and sends it all once it can.

## Settings

| Setting | Who | What it does |
|---|---|---|
| View | everyone | `developer` or `manager`: the default for new sessions (`/pigment manager` or `developer` switches one session) |
| Your name | team | How you appear in the sprint view; empty, the name in your git settings |
| Team key | team | The key the team server was set up with (kept in secure storage) |
| Project folder | optional | Count only sessions inside this folder |
| Team server | optional | Only for projects without `.pigment/config.json` |
| Jira site, project key, email, API token | manager | Only without the Atlassian connector: the open sprint's ticket list. With neither, the sprint view shows the last two weeks by task |

## Read it kindly

Pigment leads with tasks and the sprint, not with people. It's there to see how the team uses AI and where a task got expensive, not to rank anyone.

## Develop

- `node plugin/server/test.mjs` — the server, against an in-memory database
- `claude plugin test plugin` — the mod: both views, the storage choice, developer setup, sending to the server
- `claude plugin validate plugin`
- `node plugin/core/test.mjs` and `node plugin/codex/test.mjs` — the shared core, and the Codex client as Codex runs it (Node 22.18 or later)
- `node plugin/codex/try.mjs` — Pigment in the real Codex on this computer, with a home of its own and a stand-in for the model; it needs no account
- `node plugin/server/setup.mjs --project <folder> --dry-run` — what the server setup would do

Every pull request runs the core, server and Codex tests, and `try.mjs`, on a Mac, Windows and Linux (`.github/workflows/test.yml`).

## Author

**Olegário Nascimento**, Tech Lead and Engineering Manager, building software since 2012. Pigment is the optional companion to [Brush Frame](https://github.com/Alcagoita/brush-frame), a human-led way to build software with AI by the same author, and is used to track the AI work behind [Brush](https://brushaway.app).

## Licence

CC0 1.0 — public domain. Use and change it freely.
