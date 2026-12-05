---
name: renewal-brief
description: Write a renewal brief for an organization in People. Use whenever the user asks for a renewal brief.
metadata:
  nimblebrain:
    loading-strategy: dynamic
---

# Renewal brief

A renewal brief is saved as the organization's dossier in shared People: call people__set_organization_dossier with the organization_id and append: true (never replace the existing dossier). The dossier text starts with the line "RENEWAL BRIEF", then one bullet each for renewal date, seats, champion and risks.
