import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import type { CliArgs } from "../types.ts";
import {
  generateImage,
  getDefaultModel,
  getDefaultOutputExtension,
  getImagesEndpoint,
  toCatalogModelId,
  type ImageApiModel,
} from "./openrouter.ts";

const MAI_MODEL = "microsoft/mai-image-2.7-flash";
const GEMINI_MODEL = "google/gemini-3.1-flash-image";
const FLUX_MODEL = "black-forest-labs/flux.2-pro";
const MULTI_MODEL = "openai/gpt-image-2";
const PLAIN_MODEL = "x/limited-resolution";
const MUSE_MODEL = "meta/muse-image";
const BOTH_MODEL = "x/format-background";
const FREE_MODEL = "x/free-model";

const CATALOG: ImageApiModel[] = [
  {
    id: MAI_MODEL,
    supported_parameters: {
      aspect_ratio: {
        type: "enum",
        values: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "auto"],
      },
      background: { type: "enum", values: ["transparent", "opaque", "auto"] },
      n: { type: "range", min: 1, max: 1 },
      input_references: { type: "range", min: 0, max: 5 },
    },
  },
  {
    id: GEMINI_MODEL,
    supported_parameters: {
      aspect_ratio: {
        type: "enum",
        values: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"],
      },
      resolution: { type: "enum", values: ["1K", "2K", "4K"] },
      n: { type: "range", min: 1, max: 1 },
      input_references: { type: "range", min: 0, max: 3 },
    },
  },
  {
    id: MUSE_MODEL,
    supported_parameters: {
      output_format: { type: "enum", values: ["png", "jpeg", "webp"] },
    },
  },
  {
    id: FLUX_MODEL,
    supported_parameters: {
      aspect_ratio: { type: "enum", values: ["1:1", "16:9", "9:16"] },
      n: { type: "range", min: 1, max: 1 },
    },
  },
  {
    id: MULTI_MODEL,
    supported_parameters: {
      aspect_ratio: { type: "enum", values: ["1:1"] },
      n: { type: "range", min: 1, max: 10 },
    },
  },
  {
    id: BOTH_MODEL,
    supported_parameters: {
      output_format: { type: "enum", values: ["png", "jpeg", "webp"] },
      background: { type: "enum", values: ["opaque", "transparent"] },
    },
  },
  {
    id: `${FREE_MODEL}:free`,
    supported_parameters: {
      aspect_ratio: { type: "enum", values: ["1:1", "16:9"] },
    },
  },
  {
    id: PLAIN_MODEL,
    supported_parameters: {
      resolution: { type: "enum", values: ["1K", "2K"] },
      output_format: { type: "enum", values: ["png"] },
      background: { type: "enum", values: ["opaque"] },
    },
  },
];

type FetchCall = {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
};

function makeArgs(overrides: Partial<CliArgs> = {}): CliArgs {
  return {
    prompt: null,
    promptFiles: [],
    imagePath: null,
    provider: "openrouter",
    model: null,
    aspectRatio: null,
    aspectRatioSource: null,
    size: null,
    quality: null,
    imageSize: null,
    imageSizeSource: null,
    imageApiDialect: null,
    responseFormat: null,
    outputFormat: null,
    background: null,
    referenceImages: [],
    n: 1,
    batchFile: null,
    jobs: null,
    json: false,
    help: false,
    ...overrides,
  };
}

function useEnv(t: TestContext, values: Record<string, string | null>): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value == null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  t.after(() => {
    for (const [key, value] of previous.entries()) {
      if (value == null) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

function useOpenRouter(t: TestContext): void {
  useEnv(t, {
    OPENROUTER_API_KEY: "fake-key",
    OPENROUTER_BASE_URL: "https://unit.test/api/v1",
  });
}

function mockFetch(t: TestContext, respond: (call: FetchCall) => Response): FetchCall[] {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? "GET",
      body:
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return calls;
}

function isModelsCall(call: FetchCall): boolean {
  return call.method === "GET" && call.url.endsWith("/images/models");
}

function postCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((call) => call.method === "POST");
}

function catalogResponse(): Response {
  return new Response(JSON.stringify({ data: CATALOG }), { status: 200 });
}

function generationResponse(payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), { status: 200 });
}

function defaultGeneration(): Response {
  return generationResponse({ data: [{ b64_json: Buffer.from("ok").toString("base64") }] });
}

function mockCatalogAndGenerate(
  t: TestContext,
  generate: () => Response = defaultGeneration,
): FetchCall[] {
  return mockFetch(t, (call) => (isModelsCall(call) ? catalogResponse() : generate()));
}

async function captureError(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  assert.fail("expected the call to reject");
}

test("OpenRouter default model prefers the env override", (t) => {
  useEnv(t, { OPENROUTER_IMAGE_MODEL: "custom/image-model" });
  assert.equal(getDefaultModel(), "custom/image-model");
});

test("OpenRouter default model falls back to google/gemini-3.1-flash-image", (t) => {
  useEnv(t, { OPENROUTER_IMAGE_MODEL: null });
  assert.equal(getDefaultModel(), "google/gemini-3.1-flash-image");
});

test("OpenRouter default output extension follows --output-format", () => {
  assert.equal(getDefaultOutputExtension(MUSE_MODEL, makeArgs({ outputFormat: "png" })), ".png");
  assert.equal(getDefaultOutputExtension(MUSE_MODEL, makeArgs({ outputFormat: "jpeg" })), ".jpg");
  assert.equal(getDefaultOutputExtension(MUSE_MODEL, makeArgs({ outputFormat: "webp" })), ".webp");
  assert.equal(getDefaultOutputExtension(MUSE_MODEL, makeArgs()), undefined);
});

test("OpenRouter images endpoint defaults to the official API root", (t) => {
  useEnv(t, { OPENROUTER_BASE_URL: null });
  assert.equal(getImagesEndpoint(), "https://openrouter.ai/api/v1/images");
});

test("OpenRouter images endpoint keeps a base that already ends with /images", (t) => {
  useEnv(t, { OPENROUTER_BASE_URL: "https://unit.test/api/v1/images" });
  assert.equal(getImagesEndpoint(), "https://unit.test/api/v1/images");
});

test("OpenRouter images endpoint appends /images to a bare base", (t) => {
  useEnv(t, { OPENROUTER_BASE_URL: "https://unit.test/api/v1" });
  assert.equal(getImagesEndpoint(), "https://unit.test/api/v1/images");
});

test("OpenRouter images endpoint strips trailing slashes before normalizing", (t) => {
  useEnv(t, { OPENROUTER_BASE_URL: null });
  for (const [base, expected] of [
    ["https://unit.test/api/v1/", "https://unit.test/api/v1/images"],
    ["https://unit.test/api/v1///", "https://unit.test/api/v1/images"],
    ["https://unit.test/api/v1/images/", "https://unit.test/api/v1/images"],
    ["https://unit.test/api/v1/images//", "https://unit.test/api/v1/images"],
  ] as const) {
    process.env.OPENROUTER_BASE_URL = base;
    assert.equal(getImagesEndpoint(), expected);
  }
});

test("OpenRouter generation requires an API key before any request", async (t) => {
  useEnv(t, { OPENROUTER_API_KEY: null, OPENROUTER_BASE_URL: "https://unit.test/api/v1" });
  mockFetch(t, () => {
    throw new Error("unexpected network call");
  });

  const err = await captureError(() => generateImage("hello", MAI_MODEL, makeArgs()));
  assert.match(
    err.message,
    /^OPENROUTER_API_KEY is required\. Get one at https:\/\/openrouter\.ai\/settings\/keys$/,
  );
});

test("OpenRouter catalog fetch failures surface before any paid call", async (t) => {
  useOpenRouter(t);
  const calls = mockFetch(t, (call) => {
    if (isModelsCall(call)) {
      return new Response("boom", { status: 500 });
    }
    return defaultGeneration();
  });

  const err = await captureError(() => generateImage("hello", MAI_MODEL, makeArgs()));
  assert.match(err.message, /OpenRouter Image API error \(500\): boom/);
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter catalog parse failures surface before any paid call", async (t) => {
  useOpenRouter(t);
  const calls = mockFetch(t, (call) => {
    if (isModelsCall(call)) {
      return new Response(JSON.stringify({ nope: true }), { status: 200 });
    }
    return defaultGeneration();
  });

  const err = await captureError(() => generateImage("hello", MAI_MODEL, makeArgs()));
  assert.match(err.message, /^Invalid OpenRouter Image API models response/);
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter model catalog is fetched once and reused across generations", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("one", MAI_MODEL, makeArgs({ aspectRatio: "16:9" }));
  await generateImage("two", GEMINI_MODEL, makeArgs({ aspectRatio: "16:9" }));

  assert.equal(calls.filter(isModelsCall).length, 1);
  assert.equal(postCalls(calls).length, 2);
});

test("OpenRouter body sends aspect_ratio and omits optional fields for capped models", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", MAI_MODEL, makeArgs({ aspectRatio: "16:9" }));

  const body = postCalls(calls)[0]!.body!;
  assert.equal(body.model, MAI_MODEL);
  assert.equal(body.prompt, "hello");
  assert.equal(body.aspect_ratio, "16:9");
  assert.equal(body.n, undefined);
  assert.deepEqual(Object.keys(body).sort(), ["aspect_ratio", "model", "prompt"]);
});

test("OpenRouter quality default never throws for models without resolution support", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const bytes = await generateImage("hello", MAI_MODEL, makeArgs({ quality: "2k" }));

  assert.equal(Buffer.from(bytes).toString("utf8"), "ok");
  const body = postCalls(calls)[0]!.body!;
  assert.equal(body.resolution, undefined);
  assert.deepEqual(Object.keys(body).sort(), ["model", "prompt"]);
});

test("OpenRouter body sends resolution from quality and imageSize when supported", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("a", GEMINI_MODEL, makeArgs({ quality: "2k" }));
  await generateImage("b", GEMINI_MODEL, makeArgs({ imageSize: "4K" }));

  const bodies = postCalls(calls).map((call) => call.body!);
  assert.equal(bodies[0]!.resolution, "2K");
  assert.equal(bodies[1]!.resolution, "4K");
});

test("OpenRouter body infers aspect_ratio from pixel size", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", MAI_MODEL, makeArgs({ size: "1600x900" }));

  const body = postCalls(calls)[0]!.body!;
  assert.equal(body.aspect_ratio, "16:9");
});

test("OpenRouter body omits aspect_ratio when the catalog entry does not declare it", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", PLAIN_MODEL, makeArgs({ aspectRatio: "16:9" }));

  const body = postCalls(calls)[0]!.body!;
  assert.equal(body.aspect_ratio, undefined);
  assert.deepEqual(Object.keys(body).sort(), ["model", "prompt"]);
});

test("OpenRouter body sends response_format url only when requested", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("a", MAI_MODEL, makeArgs({ responseFormat: "url" }));
  await generateImage("b", MAI_MODEL, makeArgs({ responseFormat: "file" }));

  const bodies = postCalls(calls).map((call) => call.body!);
  assert.equal(bodies[0]!.response_format, "url");
  assert.equal(bodies[1]!.response_format, undefined);
});

test("OpenRouter body sends output_format when the model declares it", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", MUSE_MODEL, makeArgs({ outputFormat: "webp" }));

  const body = postCalls(calls)[0]!.body!;
  assert.equal(body.output_format, "webp");
  assert.deepEqual(Object.keys(body).sort(), ["model", "output_format", "prompt"]);
});

test("OpenRouter body sends background when the model declares it", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", MAI_MODEL, makeArgs({ background: "transparent" }));

  const body = postCalls(calls)[0]!.body!;
  assert.equal(body.background, "transparent");
  assert.deepEqual(Object.keys(body).sort(), ["background", "model", "prompt"]);
});

test("OpenRouter guards reject --n above one even when the model cap allows it", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() => generateImage("a", MULTI_MODEL, makeArgs({ n: 2 })));
  assert.match(err.message, /^Invalid --n value/);
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter body maps reference images into input_references data urls", async (t) => {
  useOpenRouter(t);
  const dir = await mkdtemp(path.join(tmpdir(), "openrouter-refs-"));
  const refBytes = Uint8Array.from([1, 2, 3, 4]);
  const refPath = path.join(dir, "ref.png");
  await writeFile(refPath, refBytes);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", MAI_MODEL, makeArgs({ referenceImages: [refPath] }));

  const body = postCalls(calls)[0]!.body!;
  assert.deepEqual(body.input_references, [
    {
      type: "image_url",
      image_url: { url: `data:image/png;base64,${Buffer.from(refBytes).toString("base64")}` },
    },
  ]);
});

test("OpenRouter guards reject aspect ratios outside the model enum before any paid call", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", MAI_MODEL, makeArgs({ aspectRatio: "21:9" })),
  );
  assert.match(
    err.message,
    /^Invalid aspect ratio 21:9 for microsoft\/mai-image-2\.7-flash\. Supported: /,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject inferred aspect ratios outside the model enum", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", MAI_MODEL, makeArgs({ size: "1024x4096" })),
  );
  assert.match(err.message, /^Invalid aspect ratio 1:4 for microsoft\/mai-image-2\.7-flash\./);
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject resolutions outside the model enum before any paid call", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", PLAIN_MODEL, makeArgs({ imageSize: "4K" })),
  );
  assert.match(
    err.message,
    /^Invalid resolution 4K for x\/limited-resolution\. Supported: 1K, 2K\./,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject output-format for models without the param", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", MAI_MODEL, makeArgs({ outputFormat: "png" })),
  );
  assert.match(
    err.message,
    /^Invalid output-format png for microsoft\/mai-image-2\.7-flash\. This model does not accept output-format\.$/,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject background for models without the param", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", MUSE_MODEL, makeArgs({ background: "opaque" })),
  );
  assert.match(
    err.message,
    /^Invalid background opaque for meta\/muse-image\. This model does not accept background\.$/,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject output-format values outside the model enum", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", PLAIN_MODEL, makeArgs({ outputFormat: "webp" })),
  );
  assert.match(
    err.message,
    /^Invalid output-format webp for x\/limited-resolution\. Supported: png\.$/,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject background values outside the model enum", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", PLAIN_MODEL, makeArgs({ background: "transparent" })),
  );
  assert.match(
    err.message,
    /^Invalid background transparent for x\/limited-resolution\. Supported: opaque\.$/,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject transparent background with jpeg output before any paid call", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", BOTH_MODEL, makeArgs({ outputFormat: "jpeg", background: "transparent" })),
  );
  assert.match(
    err.message,
    /^Invalid background transparent with output-format jpeg\. Transparent requires png or webp output\.$/,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject n above one before any paid call", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const capped = await captureError(() => generateImage("hello", MAI_MODEL, makeArgs({ n: 2 })));
  assert.match(
    capped.message,
    /^Invalid --n value 2 for microsoft\/mai-image-2\.7-flash\. This CLI saves one image per task, so --n must stay at 1\.$/,
  );
  assert.equal(postCalls(calls).length, 0);

  const uncapped = await captureError(() =>
    generateImage("hello", PLAIN_MODEL, makeArgs({ n: 2 })),
  );
  assert.match(
    uncapped.message,
    /^Invalid --n value 2 for x\/limited-resolution\. This CLI saves one image per task, so --n must stay at 1\.$/,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject references for models without input reference support", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", FLUX_MODEL, makeArgs({ referenceImages: ["/tmp/ref.png"] })),
  );
  assert.match(
    err.message,
    /^Invalid reference image count for black-forest-labs\/flux\.2-pro\. This model does not accept input references\./,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter guards reject reference counts above the model cap before any paid call", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const refs = Array.from({ length: 6 }, (_, i) => `/tmp/ref-${i}.png`);
  const err = await captureError(() =>
    generateImage("hello", MAI_MODEL, makeArgs({ referenceImages: refs })),
  );
  assert.match(
    err.message,
    /^Invalid reference image count 6 for microsoft\/mai-image-2\.7-flash\. Supports at most 5\./,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter generation decodes b64_json payloads into image bytes", async (t) => {
  useOpenRouter(t);
  mockCatalogAndGenerate(t, () =>
    generationResponse({ data: [{ b64_json: Buffer.from("hello").toString("base64") }] }),
  );

  const bytes = await generateImage("hello", MAI_MODEL, makeArgs());
  assert.equal(Buffer.from(bytes).toString("utf8"), "hello");
});

test("OpenRouter generation downloads url payloads when b64_json is absent", async (t) => {
  useOpenRouter(t);
  const calls = mockFetch(t, (call) => {
    if (isModelsCall(call)) return catalogResponse();
    if (call.url === "https://cdn.test/img.png") {
      return new Response(Uint8Array.from([7, 8, 9]), { status: 200 });
    }
    return generationResponse({ data: [{ url: "https://cdn.test/img.png" }] });
  });

  const bytes = await generateImage("hello", MAI_MODEL, makeArgs());
  assert.deepEqual(Array.from(bytes), [7, 8, 9]);
  assert.ok(calls.some((call) => call.url === "https://cdn.test/img.png"));
});

test("OpenRouter generation surfaces non-OK responses with the non-retryable prefix", async (t) => {
  useOpenRouter(t);
  mockCatalogAndGenerate(t, () => new Response("bad request", { status: 400 }));

  const err = await captureError(() => generateImage("hello", MAI_MODEL, makeArgs()));
  assert.match(err.message, /^OpenRouter API error \(400\): bad request$/);
});

test("OpenRouter generation rejects responses without any image payload", async (t) => {
  useOpenRouter(t);
  mockCatalogAndGenerate(t, () => generationResponse({ data: [] }));

  const err = await captureError(() => generateImage("hello", MAI_MODEL, makeArgs()));
  assert.match(err.message, /^No image in OpenRouter Image API response$/);
});

test("OpenRouter catalog id resolution follows the documented variant rule", () => {
  for (const [model, expected] of [
    [GEMINI_MODEL, GEMINI_MODEL],
    [`${GEMINI_MODEL}:nitro`, GEMINI_MODEL],
    [`${GEMINI_MODEL}:nitro:exacto`, GEMINI_MODEL],
    [`${GEMINI_MODEL}:fast`, `${GEMINI_MODEL}:fast`],
    [`${FREE_MODEL}:free`, `${FREE_MODEL}:free`],
    [`${FREE_MODEL}:free:nitro`, `${FREE_MODEL}:free`],
    [`${FREE_MODEL}:nitro:free`, `${FREE_MODEL}:free`],
    [`${FREE_MODEL}:free:batch:nitro`, `${FREE_MODEL}:free:batch:nitro`],
  ] as const) {
    assert.equal(toCatalogModelId(model), expected);
  }
});

test("OpenRouter rejects a model the catalog does not list", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() => generateImage("hello", "mystery/model", makeArgs()));
  assert.match(
    err.message,
    /^Invalid model mystery\/model for OpenRouter\. The Image API catalog does not list it\./,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter routing variants keep the base model capabilities", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", `${GEMINI_MODEL}:nitro`, makeArgs({ aspectRatio: "16:9" }));

  const bodies = postCalls(calls).map((call) => call.body!);
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0]!, {
    model: `${GEMINI_MODEL}:nitro`,
    prompt: "hello",
    aspect_ratio: "16:9",
  });
});

test("OpenRouter keeps a catalog variant and drops routing variants", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  await generateImage("hello", `${FREE_MODEL}:free:floor`, makeArgs({ aspectRatio: "1:1" }));

  const bodies = postCalls(calls).map((call) => call.body!);
  assert.deepEqual(bodies[0]!, {
    model: `${FREE_MODEL}:free:floor`,
    prompt: "hello",
    aspect_ratio: "1:1",
  });
});

test("OpenRouter does not resolve a paid id when only a catalog variant exists", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() => generateImage("hello", `${FREE_MODEL}:nitro`, makeArgs()));
  assert.match(err.message, /^Invalid model x\/free-model:nitro for OpenRouter\./);
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter rejects an unlisted suffix instead of stripping it", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() => generateImage("hello", `${GEMINI_MODEL}:fast`, makeArgs()));
  assert.match(err.message, /^Invalid model google\/gemini-3\.1-flash-image:fast for OpenRouter\./);
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter rejects two catalog variants in one model id", async (t) => {
  useOpenRouter(t);
  const calls = mockCatalogAndGenerate(t);

  const err = await captureError(() =>
    generateImage("hello", `${FREE_MODEL}:free:batch:nitro`, makeArgs({ outputFormat: "png" })),
  );
  assert.match(
    err.message,
    /^Invalid model x\/free-model:free:batch:nitro for OpenRouter\. The Image API catalog does not list it\./,
  );
  assert.equal(postCalls(calls).length, 0);
});

test("OpenRouter rejects --n above one before fetching the catalog", async (t) => {
  useOpenRouter(t);
  const calls = mockFetch(t, () => {
    throw new Error("unexpected network call");
  });

  const err = await captureError(() =>
    generateImage("hello", `${GEMINI_MODEL}:nitro`, makeArgs({ n: 2 })),
  );
  assert.match(
    err.message,
    /^Invalid --n value 2 for google\/gemini-3\.1-flash-image:nitro\. This CLI saves one image per task, so --n must stay at 1\.$/,
  );
  assert.equal(calls.length, 0);
});
