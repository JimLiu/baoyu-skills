# OpenRouter

Default model: `google/gemini-3.1-flash-image`.

## Common Models

Use full OpenRouter model IDs:
- `google/gemini-3.1-flash-image` (recommended — supports image output and reference-image workflows)
- `google/gemini-2.5-flash-image-preview`
- `black-forest-labs/flux.2-pro`
- Any other OpenRouter image-capable model ID

## Behavior Notes

- OpenRouter image generation uses the dedicated Image API (`POST /api/v1/images`)
- Per-model parameters come from `GET /api/v1/images/models`
- `--ref` maps to `input_references`, capped at the model's per-model limit
- `--imageSize` maps to `resolution` when the model supports it; models without it ignore the hint
- `--size <WxH>` infers an aspect ratio, sent when the model supports it
- `--n` above 1 is rejected before any paid call, because the CLI saves one image per task
