---
name: pigment
description: Open Pigment's reports and views. Use only when the person writes $pigment or asks for Pigment by name, such as "$pigment sprint 23", "$pigment sprint 23 people", "$pigment month", "$pigment evolution", "$pigment manager" or "$pigment developer".
---

# Pigment

Pigment counts what AI work costs. Pass on what the person asked for and say what comes back; work nothing out yourself.

- `manager` or `developer`: call `pigment_view` with that view. It changes this chat only.
- `sprint`, `sprint 23`, `sprint last`, `month`, `month november`, `evolution`, any of them with `people` at the end: call `pigment_report` with those words as they are.
- Nothing after `$pigment`: call `pigment_view` with no view.

Answer with the sentence the tool gives back, and nothing more. Don't read the files it names.
