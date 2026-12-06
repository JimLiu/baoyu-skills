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
- Routing suffixes (`:nitro`, `:floor`, `:exacto`, `:online`) keep the base model's parameters; a `:free` catalog variant resolves to its own entry, an unlisted suffix is not stripped, and an id carrying two catalog variants is rejected
- A model id the catalog does not list is rejected before any paid call, with the catalog URL in the message
- `--output-format` maps to `output_format` and `--background` maps to `background`; each is sent only for models that declare it, and rejected client-side otherwise
- `--background transparent` combined with `--output-format jpeg` is rejected before any paid call — transparent requires png or webp output
- When `--output-format` is set, the default output file extension follows it (`.png`, `.jpg`, `.webp`)
