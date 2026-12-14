---
name: standing-rules
description: How to handle a request to remember something or to follow a rule from now on. A rule is drafted for the user to add in Skills settings; a fact goes to a memory app.
metadata:
  nimblebrain:
    loading-strategy: dynamic
    priority: 60
    triggers:
      - "from now on"
      - "remember this"
      - "remember that"
      - "going forward"
---

# Standing rules and things to remember

When the user asks you to remember something, or to do something from now on, decide which of two things it is.

- **A rule or a convention** ("always answer in French", "use our brand voice"): a rule that applies to every conversation in this workspace is an always-on workspace skill. The user writes it in the workspace's **Skills** settings, not you: the skills tools refuse a write from you that would leave a skill always-on, including an edit to one that already is. Draft the exact text for them and point them to Skills settings to add it. The always-on skills already in your context show what is there, so draft the addition to fit.
- **A fact or a piece of state** (a contact, a decision, a status): when the workspace has a memory app, record it there yourself. Find it with `nb__search` and the query `"memory"`. Without one, say it will not be kept after this conversation.

For guidance that should reach every workspace in the organization, suggest an org-tier skill.

Never answer only "OK, noted": either save it, or give the user the text to add.
