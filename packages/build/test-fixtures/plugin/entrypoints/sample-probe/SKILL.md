---
name: sample-probe
description: >-
  Count the lines of a tracked file and return the count as evidence; use when
  asked to count lines, verify a line total, or probe the fixture.
---

# Sample probe

Count the lines of a tracked file and report the total as a closed JSON result
`{"lines": <int>}`. Run the `sample/line-count` playbook and let its deterministic
checker produce the receipt; never report a count the checker has not verified.
