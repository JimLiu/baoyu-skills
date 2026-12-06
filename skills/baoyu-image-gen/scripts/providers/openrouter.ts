import path from "node:path";
import { readFile } from "node:fs/promises";
import type { CliArgs } from "../types";

const DEFAULT_MODEL = "google/gemini-3.1-flash-image";

export type ImageApiParam =
  | { type: "enum"; values: string[] }
  | { type: "range"; min: number; max: number };

export type ImageApiModel = {
  id: string;
  supported_parameters?: Record<string, ImageApiParam>;
};

type ImageApiInputReference = {
  type: "image_url";
  image_url: { url: string };
};

export type ImageApiRequestBody = {
  model: string;
  prompt: string;
  response_format?: "url" | "b64_json";
  aspect_ratio?: string;
  resolution?: string;
  n?: number;
  input_references?: ImageApiInputReference[];
  output_format?: string;
  background?: string;
};

export type ImageApiResponse = {
  created?: number;
  data?: Array<{ url?: string; b64_json?: string; media_type?: string }>;
  expires_at?: number | null;
  usage?: { cost?: number };
};

let imagesModels: ImageApiModel[] | null = null;

export function getDefaultModel(): string {
  return process.env.OPENROUTER_IMAGE_MODEL || DEFAULT_MODEL;
}

function getApiKey(): string | null {
  return process.env.OPENROUTER_API_KEY || null;
}

const CATALOG_VARIANTS = new Set(["free", "batch", "thinking", "extended"]);
const ROUTING_VARIANTS = new Set(["nitro", "floor", "exacto", "online"]);

export function toCatalogModelId(model: string): string {
  const [base = model, ...suffixes] = model.split(":");

  if (suffixes.length === 0) return base;

  const known = suffixes.every(
    (suffix) => CATALOG_VARIANTS.has(suffix) || ROUTING_VARIANTS.has(suffix),
  );
  if (!known) return model;

  const catalogVariants = suffixes.filter((suffix) => CATALOG_VARIANTS.has(suffix));
  if (catalogVariants.length > 1) return model;

  const catalogVariant = catalogVariants[0];
  return catalogVariant ? `${base}:${catalogVariant}` : base;
}

export function getImagesEndpoint(): string {
  const base = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(
    /\/+$/g,
    "",
  );
  return base.endsWith("/images") ? base : `${base}/images`;
}

export function getDefaultOutputExtension(_model: string, args: CliArgs): string | undefined {
  if (args.outputFormat === "png") return ".png";
  if (args.outputFormat === "jpeg") return ".jpg";
  if (args.outputFormat === "webp") return ".webp";
  return undefined;
}

function getHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };

  const referer = process.env.OPENROUTER_HTTP_REFERER?.trim();
  if (referer) {
    headers["HTTP-Referer"] = referer;
  }

  const title = process.env.OPENROUTER_TITLE?.trim();
  if (title) {
    headers["X-OpenRouter-Title"] = title;
    headers["X-Title"] = title;
  }

  return headers;
}

function parsePixelSize(value: string): { width: number; height: number } | null {
  const match = value.match(/^(\d+)\s*[xX]\s*(\d+)$/);
  if (!match) return null;

  const width = parseInt(match[1]!, 10);
  const height = parseInt(match[2]!, 10);

  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }

  return { width, height };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x || 1;
}

function inferAspectRatio(size: string | null): string | null {
  if (!size) return null;
  const parsed = parsePixelSize(size);
  if (!parsed) return null;

  const divisor = gcd(parsed.width, parsed.height);
  return `${parsed.width / divisor}:${parsed.height / divisor}`;
}

function inferImageSize(size: string | null): "1K" | "2K" | "4K" | null {
  if (!size) return null;
  const parsed = parsePixelSize(size);
  if (!parsed) return null;

  const longestEdge = Math.max(parsed.width, parsed.height);
  if (longestEdge <= 1024) return "1K";
  if (longestEdge <= 2048) return "2K";
  return "4K";
}

function getImageSize(args: CliArgs): "1K" | "2K" | "4K" | null {
  if (args.imageSize) return args.imageSize as "1K" | "2K" | "4K";

  const inferredFromSize = inferImageSize(args.size);
  if (inferredFromSize) return inferredFromSize;

  if (args.quality === "normal") return "1K";
  if (args.quality === "2k") return "2K";
  return null;
}

function getMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

async function readImageAsDataUrl(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return `data:${getMimeType(filePath)};base64,${bytes.toString("base64")}`;
}

function decodeDataUrl(value: string): Uint8Array | null {
  const match = value.match(/^data:image\/[^;]+;base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  return Uint8Array.from(Buffer.from(match[1]!, "base64"));
}

async function downloadImage(value: string): Promise<Uint8Array> {
  const inline = decodeDataUrl(value);
  if (inline) return inline;

  if (value.startsWith("http://") || value.startsWith("https://")) {
    const response = await fetch(value);
    if (!response.ok) {
      throw new Error(`Failed to download OpenRouter image: ${response.status}`);
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  }

  return Uint8Array.from(Buffer.from(value, "base64"));
}

async function loadImagesModels(
  endpoint: string,
  headers: Record<string, string>,
): Promise<ImageApiModel[]> {
  if (imagesModels) return imagesModels;

  const response = await fetch(`${endpoint}/models`, { method: "GET", headers });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenRouter Image API error (${response.status}): ${errorText}`);
  }

  const parsed = (await response.json()) as { data?: ImageApiModel[] };
  if (!Array.isArray(parsed.data)) {
    throw new Error("Invalid OpenRouter Image API models response: expected a data array");
  }

  imagesModels = parsed.data;
  return imagesModels;
}

async function buildImagesRequestBody(
  prompt: string,
  model: string,
  args: CliArgs,
  caps: ImageApiModel,
): Promise<ImageApiRequestBody> {
  const params = caps.supported_parameters ?? {};
  const body: ImageApiRequestBody = { model, prompt };

  if (args.responseFormat === "url") {
    body.response_format = "url";
  }

  const aspectRatio = args.aspectRatio ?? inferAspectRatio(args.size);
  if (aspectRatio && params.aspect_ratio) {
    const cap = params.aspect_ratio;
    if (cap.type === "enum" && !cap.values.includes(aspectRatio)) {
      throw new Error(
        `Invalid aspect ratio ${aspectRatio} for ${model}. Supported: ${cap.values.join(", ")}.`,
      );
    }
    body.aspect_ratio = aspectRatio;
  }

  const imageSize = getImageSize(args);
  if (imageSize && params.resolution) {
    const cap = params.resolution;
    if (cap.type === "enum" && !cap.values.includes(imageSize)) {
      throw new Error(
        `Invalid resolution ${imageSize} for ${model}. Supported: ${cap.values.join(", ")}.`,
      );
    }
    body.resolution = imageSize;
  } else if (imageSize) {
    console.error(`${model} does not support resolution, ignoring size hint ${imageSize}.`);
  }

  if (args.outputFormat) {
    const cap = params.output_format;
    if (!cap || cap.type !== "enum") {
      throw new Error(
        `Invalid output-format ${args.outputFormat} for ${model}. This model does not accept output-format.`,
      );
    }
    if (!cap.values.includes(args.outputFormat)) {
      throw new Error(
        `Invalid output-format ${args.outputFormat} for ${model}. Supported: ${cap.values.join(", ")}.`,
      );
    }
    body.output_format = args.outputFormat;
  }

  if (args.background) {
    const cap = params.background;
    if (!cap || cap.type !== "enum") {
      throw new Error(
        `Invalid background ${args.background} for ${model}. This model does not accept background.`,
      );
    }
    if (!cap.values.includes(args.background)) {
      throw new Error(
        `Invalid background ${args.background} for ${model}. Supported: ${cap.values.join(", ")}.`,
      );
    }
    body.background = args.background;
  }

  if (body.background === "transparent" && body.output_format === "jpeg") {
    throw new Error(
      "Invalid background transparent with output-format jpeg. Transparent requires png or webp output.",
    );
  }

  if (args.referenceImages.length > 0) {
    const cap = params.input_references;
    if (!cap || cap.type !== "range") {
      throw new Error(
        `Invalid reference image count for ${model}. This model does not accept input references.`,
      );
    }
    if (args.referenceImages.length > cap.max) {
      throw new Error(
        `Invalid reference image count ${args.referenceImages.length} for ${model}. Supports at most ${cap.max}.`,
      );
    }
    body.input_references = [];
    for (const refPath of args.referenceImages) {
      body.input_references.push({
        type: "image_url",
        image_url: { url: await readImageAsDataUrl(refPath) },
      });
    }
  }

  return body;
}

async function postImages(
  endpoint: string,
  headers: Record<string, string>,
  body: ImageApiRequestBody,
): Promise<Uint8Array> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenRouter API error (${response.status}): ${errorText}`);
  }

  const result = (await response.json()) as ImageApiResponse;
  if (result.usage?.cost != null) {
    console.error(`OpenRouter Image API cost: ${result.usage.cost}`);
  }

  const first = result.data?.[0];
  if (first?.b64_json) {
    return Uint8Array.from(Buffer.from(first.b64_json, "base64"));
  }
  if (first?.url) {
    return downloadImage(first.url);
  }
  throw new Error("No image in OpenRouter Image API response");
}

function findCaps(models: ImageApiModel[], model: string): ImageApiModel | undefined {
  const exact = models.find((entry) => entry.id === model);
  if (exact) return exact;

  const catalogId = toCatalogModelId(model);
  if (catalogId === model) return undefined;

  return models.find((entry) => entry.id === catalogId);
}

export async function generateImage(
  prompt: string,
  model: string,
  args: CliArgs,
): Promise<Uint8Array> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error(
      "OPENROUTER_API_KEY is required. Get one at https://openrouter.ai/settings/keys",
    );
  }

  if (args.n > 1) {
    throw new Error(
      `Invalid --n value ${args.n} for ${model}. This CLI saves one image per task, so --n must stay at 1.`,
    );
  }

  const endpoint = getImagesEndpoint();
  const headers = getHeaders(apiKey);
  const models = await loadImagesModels(endpoint, headers);
  const caps = findCaps(models, model);

  if (!caps) {
    throw new Error(
      `Invalid model ${model} for OpenRouter. The Image API catalog does not list it. See https://openrouter.ai/api/v1/images/models for supported ids.`,
    );
  }

  return postImages(endpoint, headers, await buildImagesRequestBody(prompt, model, args, caps));
}
