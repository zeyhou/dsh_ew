---
description: "Embodied Waveform branding for the source application sidebar."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-brand-official

English | [中文](README.zh.md)

## Summary

This plugin fills the sidebar's brand mark and name slots with the Embodied Waveform artwork in official client builds. Local builds use the sidebar's branded build badge. The Windows public Profile uses its own plugin for the sidebar, home mark and waveform animation.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

When providing sidebar artwork through another plugin, disable this entry in your client composition and register components for `sidebar.brand.mark` and `sidebar.brand.name`.

<a id="model-experience"></a>
## Model Experience

None, as this package supplies browser presentation.

#### KV Cache effect

Model request caching is independent of these slots.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Official client builds use fixed sidebar artwork. A different brand requires a different slot occupant.

<a id="dev-note"></a>
### Dev Note

The browser entry point registers both sidebar slots together. See [`src/client/index.ts`](src/client/index.ts).
