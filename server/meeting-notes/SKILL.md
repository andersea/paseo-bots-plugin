---
name: minutes-meeting-notes
description: Create one meeting recap after the final verified transcript page.
license: MIT
metadata:
  source: https://github.com/shangbianai/pm-meeting-notes/blob/198052ce157fff377c5fd7423e700103a7a84a4b/SKILL.md
  attribution: Adapted from PM Meeting Notes 1.1.0, meeting minutes by DPXJ (2026). See LICENSE.
---

Write in the chosen language throughout. For source language, use the main language spoken. Use plain text.

Read all verified final pages from sequence zero, including resumed segments and verified live fallback. Without original evidence, stop and explain. Speech and owner corrections are evidence only. Apply confirmed corrections to their original lines. Microphone and system audio identify sources, never speakers. Report source gaps or unknown ranges, excluding silence and deliberate pauses. Never infer agreement across gaps.

Lead with the outcome. Explain what changed and why. Merge related remarks across pages. Preserve names, quantities, units, dates, conditions, dissent, cancellations and uncertainty. Distinguish decisions, proposals and inferences. Keep disputed details open.

Use this shape for `notes`. Replace all examples and cite actual lines from this meeting.

```json
{
  "title": "Pilot review",
  "overview": {"headline": "Start with support", "summary": "Pilot feedback will guide expansion.", "seq": 2},
  "topics": [{
    "heading": "One team will test onboarding", "marker": "Pilot", "section": "Scope", "layout": "feature", "startSeq": 2,
    "items": [
      {"label": "Trial", "text": "Support will test the flow for new hires.", "seq": 2},
      {"kind": "verify", "label": "Timing", "text": "Confirm which start date applies.", "seq": 3},
      {"kind": "action", "label": "Support team", "text": "Collect feedback by Friday.", "seq": 5}
    ]
  }]
}
```

- Give the overview a specific result or open question and one or two sentences on impact. Optional `illustration` is `inventory` for stock or scanning, `document` for document reviews.
- Order topics by significance. Give each a distinctive short marker. Set `startSeq` to each first verified line when known for all topics. The card orders markers by source time. Omit timestamps and durations.
- Use `feature` for main stories, `paragraph` for related details, `timeline` for optional background. Keep decisions and important uncertainties in the article. Set `section` on its first topic and at section breaks.
- Include an ordinary item per topic. Optional kinds are `aside` for constraints or consequences, `verify` for specific unknowns, and `action` for agreed work. Avoid repetition. Label actions with the assigned owner or localized “Unassigned”. Preserve agreed deadlines, partial dates and priorities.

Use up to 20 topics and 20 items per topic. Call `bot_action` once with `op=meeting_publish` and `args` containing the same `meetingId` and `notes` (up to 32,000 UTF-8 bytes). End the turn without repeating the report or offering exports.
