# Why MPT

Lots of folks have built tools to orchestrate multiple CLI agents and harnesses. So why
did I make my own?

## Motivation

1. **Tab overload.** Every option I looked at felt like tabs and tabs of ongoing
   chats, and that was intimidating.
2. **It's task management.** Thinking about what GenAI was doing to my day — more
   items, more context switching — felt familiar. It was a mix of the standard agile
   work models (Scrum, Kanban) and personal task systems (GTD, BuJo, TODO lists).
3. **Context windows go bad.** I kept seeing things get lost in the middle of a long
   chat, or recency bias take over. I wanted each piece of work to start with a clean
   context.
4. **Durable state.** I didn't like the idea of my work living in some agent's memory.
   I wanted something durable that I could read, diff and roll back.

So I wanted a way to define work, have any agent pick it up with a clean context, and
keep it all tracked in a git repo. That evolved a few times into what MPT is today.

## What MPT is

MPT is a small service (the daemon) with a queue of work, plus a team of
[teammates](guide/glossary.md#teammate) — Pi agents by default — each in its own
tmux window or herdr tab. They poll for work, claim it, do it, and start a fresh
session for the next run. Work is a [story](guide/glossary.md#story), a task, or a
[scheduled job](guide/glossary.md#scheduled), created in the web UI or by working with
your [assistant](guide/glossary.md#assistant). Completions and failures land in your
[Inbox](guide/glossary.md#inbox). The team's stories, tasks, threads and notes are
plain files in the team directory, autosaved to git.

Then there's the stuff you know should become work but isn't yet. The
[Thoughts](guide/05-thoughts-and-triage.md) board is for sticky notes: jot an idea
down, and as you refine it, [triage](guide/glossary.md#triage) proposes work for you
to accept, edit or reject.

## The primitives

All of this is built on a few primitives:

- **[WorkDef](guide/glossary.md#workdef)** — what we want an agent to do; a **task**
  in the UI. Think of it as the structured prompt (a goal, acceptance criteria,
  context) plus the [directory](guide/glossary.md#directory) to work in.
- **[Persona](guide/glossary.md#persona)** — instructions for a role (implementer,
  reviewer, triage…) put at the top of the prompt. The persona library lets you mix
  and match, so the same teammate can change roles from one run to the next.
- **[WorkItem](guide/glossary.md#workitem)** — what MPT turns a WorkDef, its persona,
  its [thread](guide/glossary.md#thread) of comments and more into when it hands the
  work to a teammate: the runtime instance, a single attempt. The UI calls it a
  **[run](guide/glossary.md#run)**; a retry is always a fresh one.

New here? [QUICKSTART.md](../QUICKSTART.md) gets a team running, and
[GUIDE.md](../GUIDE.md) is the user guide.
