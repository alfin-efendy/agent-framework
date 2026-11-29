---
name: proof
description: >-
  COMPETING losing entrypoint carrying the token
  afw-loader-competing-claude-user-settings-loses. This description is
  deliberately distinct from the generated entrypoint so that, when the host
  loads this competing plugin, it surfaces this losing marker to the provider.
  The generated entrypoint never carries this marker.
---

# proof (competing control fixture)

This is the competing plugin's entrypoint, used only in the precedence control
run. When the host loads this plugin alone, it injects this entrypoint's losing
description to the offline provider, which records that the losing token
`afw-loader-competing-claude-user-settings-loses` is observable through the host.

In the two-candidate run this plugin is seeded at the lower-precedence
user-settings location and must lose to the generated plugin, so this losing
marker must be ABSENT and the generated entrypoint's description present instead.
