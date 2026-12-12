import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import type { Plugin as PluginV2 } from "@opencode/plugin";
import type {
  Config,
  Hooks,
  Plugin,
  PluginModule,
  PluginOptions,
} from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import { parseCatalogModel } from "./catalog.js";
import { discoveryStatus } from "./discovery-status.js";

// encodeURIComponent rejects route labels containing unpaired surrogates.
const routeLabel = tool.schema.string().regex(/^\P{Surrogate}*$/u);
// Preserve extra Aperture fields returned by the lookup tools.
const apertureModel = tool.schema.looseObject({
  id: tool.schema.string().regex(/\S/),
  metadata: tool.schema
    .looseObject({
      provider: tool.schema
        .looseObject({
          id: routeLabel.nullish(),
          name: routeLabel.nullish(),
        })
        .nullish(),
    })
    .nullish(),
});
type ApertureModel = ReturnType<typeof apertureModel.parse>;

type ApertureProviderCompatibility = Record<string, boolean | undefined>;

const apertureProvider = tool.schema.object({
  id: routeLabel.trim().min(1),
  compatibility: tool.schema
    .record(tool.schema.string(), tool.schema.boolean())
    .nullish()
    .transform((value) => value ?? undefined),
});
type ApertureProviderMetadata = ReturnType<typeof apertureProvider.parse>;

type ApertureProviderFetchResult = {
  providers: Map<string, ApertureProviderMetadata>;
  degraded: boolean;
};

interface ApertureConfig {
  baseUrl?: string;
  apiKey?: string;
  modelsDevUrl?: string;
  modelsDevPath?: string;
  disableModelsDev?: boolean;
}

type ModelsDevModel = NonNullable<ReturnType<typeof parseCatalogModel>>;
type ModelCost = NonNullable<ModelsDevModel["cost"]>;
type ApertureModelConfig = Partial<
  Omit<ModelsDevModel, "canonical_model_id" | "reasoning_options">
> & {
  options?: {
    thinking?: {
      type?: string;
    };
    [key: string]: unknown;
  };
  headers?: Record<string, string>;
  variants?: Record<string, Record<string, unknown>>;
};

type ToastVariant = "success" | "warning" | "error";

type ModelsDevProvider = {
  models: Map<string, ModelsDevModel>;
  normalized: Map<string, ModelsDevModel[]>;
  canonical: Map<string, ModelsDevModel[]>;
};

type CatalogEntry = {
  model: ModelsDevModel;
  inferred?: boolean;
};

type ModelsDevCatalog = {
  providers: Map<string, ModelsDevProvider>;
  byModel: Map<string, ModelsDevModel[]>;
};

function indexValue<T>(index: Map<string, T[]>, key: string, value: T): void {
  const values = index.get(key);
  if (values) values.push(value);
  else index.set(key, [value]);
}

const catalogRecord = tool.schema.record(
  tool.schema.string(),
  tool.schema.unknown(),
);
const catalogProvider = tool.schema.object({
  id: tool.schema.string(),
  name: tool.schema.string(),
  npm: tool.schema.string().optional(),
  api: tool.schema.string().optional(),
  models: catalogRecord,
});

type ApertureProtocol =
  | "openai_responses"
  | "anthropic_messages"
  | "openai_chat"
  | "google_vertex"
  | "google_vertex_anthropic"
  | "bedrock"
  | "gemini_generate_content";

type ModelDefaultsResult = {
  defaults: Omit<ApertureModelConfig, "id" | "name">;
  matchedModelsDev: boolean;
};

const STARTUP_MODEL_STABILIZATION_DEADLINE_MS = 4_000;
const STARTUP_FETCH_TIMEOUT_MS = 2_000;
const STARTUP_POLL_INTERVAL_MS = 250;
const STARTUP_MIN_FETCH_TIMEOUT_MS = 750;
const INTERACTIVE_FETCH_TIMEOUT_MS = 5_000;
const MODELS_DEV_FETCH_TIMEOUT_MS = 3_000;

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

type ApertureProviderGroup = {
  id: string;
  name: string;
  routeProviderID?: string;
  protocol: ApertureProtocol;
};

function normalizeModelLookup(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[_:\s.]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function stripLookupTag(value: string): string {
  const tagIndex = value.indexOf(":", value.lastIndexOf("/") + 1);
  return tagIndex === -1 ? value : value.slice(0, tagIndex);
}

function lookupKeys(id: string): Set<string> {
  const untagged = stripLookupTag(id);
  return new Set([
    id,
    id.toLowerCase(),
    untagged,
    untagged.toLowerCase(),
    normalizeModelLookup(untagged),
    normalizeModelLookup(id),
  ]);
}

function findProviderModel(
  provider: ModelsDevProvider,
  keys: Set<string>,
): ModelsDevModel | undefined {
  for (const key of keys) {
    const candidate = provider.models.get(key);
    if (candidate) return candidate;
  }
  const matches = new Set(
    [...keys].flatMap((key) => provider.normalized.get(key) ?? []),
  );
  return matches.size === 1 ? [...matches][0] : undefined;
}

function findModelsDevEntry(
  model: ApertureModel,
  catalog?: ModelsDevCatalog,
  apertureProvider?: ApertureProviderMetadata,
): CatalogEntry | undefined {
  if (!catalog) return undefined;

  const keys = lookupKeys(model.id);
  const providerID =
    apertureProvider?.id ?? model.metadata?.provider?.id?.trim();
  const baseID = providerID?.split("-x-", 1)[0];
  if (baseID) {
    const untagged = stripLookupTag(baseID);
    const provider =
      catalog.providers.get(baseID) ??
      catalog.providers.get(baseID.toLowerCase()) ??
      catalog.providers.get(untagged) ??
      catalog.providers.get(untagged.toLowerCase());
    if (provider) {
      const match = findProviderModel(provider, keys);
      if (match) return { model: match };
    }
  }

  // A publisher prefix is evidence for an inferred match, not a route override.
  const untagged = stripLookupTag(model.id);
  const slash = untagged.indexOf("/");
  const publisher =
    slash > 0
      ? catalog.providers.get(untagged.slice(0, slash).toLowerCase())
      : undefined;
  const published =
    publisher &&
    findProviderModel(publisher, lookupKeys(untagged.slice(slash + 1)));
  const matches = new Set(
    [...keys].flatMap((key) => catalog.byModel.get(key) ?? []),
  );
  if (published) matches.add(published);

  const identities = new Set<string>();
  for (const match of matches) {
    if (match.canonical_model_id) identities.add(match.canonical_model_id);
  }
  if (identities.size > 1) return undefined;
  const unique =
    published ?? (matches.size === 1 ? [...matches][0] : undefined);
  const fallback = unique && { model: unique, inferred: true };
  const [canonicalID] = identities;
  if (!canonicalID) return fallback;

  const separator = canonicalID.indexOf("/");
  if (separator <= 0) return fallback;
  const owner = catalog.providers.get(canonicalID.slice(0, separator));
  if (!owner) return fallback;
  const canonical = findProviderModel(
    owner,
    new Set([canonicalID, ...lookupKeys(canonicalID.slice(separator + 1))]),
  );
  if (
    canonical?.canonical_model_id &&
    canonical.canonical_model_id !== canonicalID
  )
    return undefined;

  const aliases = owner.canonical.get(canonicalID) ?? [];
  const active = aliases.filter(
    (candidate) => candidate.status !== "deprecated",
  );
  const preferred = [
    owner === publisher ? published : undefined,
    findProviderModel(owner, keys),
    canonical,
  ].find((candidate) => candidate && candidate.status !== "deprecated");
  const selected = preferred ?? (active.length === 1 ? active[0] : undefined);
  if (selected) return { model: selected, inferred: true };
  if (active.length) return undefined;
  const retired = canonical ?? (aliases.length === 1 ? aliases[0] : undefined);
  return retired ? { model: retired, inferred: true } : fallback;
}

function getApertureProtocol(
  compatibility?: ApertureProviderCompatibility,
): ApertureProtocol {
  if (compatibility?.openai_responses) return "openai_responses";
  if (compatibility?.anthropic_messages) return "anthropic_messages";
  if (compatibility?.openai_chat) return "openai_chat";
  if (compatibility?.google_generate_content) return "google_vertex";
  if (compatibility?.google_raw_predict) return "google_vertex_anthropic";
  if (compatibility?.bedrock_model_invoke || compatibility?.bedrock_converse)
    return "bedrock";
  if (compatibility?.gemini_generate_content) return "gemini_generate_content";
  return "openai_chat";
}

function getProviderGroup(
  model: ApertureModel,
  providers?: Map<string, ApertureProviderMetadata>,
): ApertureProviderGroup {
  const providerID = model.metadata?.provider?.id?.trim();
  const providerName = model.metadata?.provider?.name?.trim();
  const routeProviderID = providerID || providerName;

  if (!routeProviderID) {
    return {
      id: "aperture",
      name: "Aperture",
      protocol: "openai_chat",
    };
  }

  const protocol = getApertureProtocol(
    providers?.get(routeProviderID)?.compatibility,
  );

  return {
    id: `aperture-${encodeURIComponent(routeProviderID)}`,
    name: `Aperture/${providerName || routeProviderID}`,
    routeProviderID,
    protocol,
  };
}

function getModelProviderKey(
  model: ApertureModel,
  providers?: Map<string, ApertureProviderMetadata>,
): string {
  const group = getProviderGroup(model, providers);
  return `${group.id}:${group.protocol}:${model.id}`;
}

function getApertureRouteModelID(
  model: ApertureModel,
  providers?: Map<string, ApertureProviderMetadata>,
): string {
  const routeProviderID = getProviderGroup(model, providers).routeProviderID;
  return routeProviderID ? `${routeProviderID}/${model.id}` : model.id;
}

function requiresOpenCodeSessionHeader(routeProviderID?: string): boolean {
  const providerID = routeProviderID?.split("-x-", 1)[0].toLowerCase();
  return providerID === "opencode" || providerID === "opencode-go";
}

function getProviderSDKConfig(
  protocol: ApertureProtocol,
  baseUrl: string,
  apiKey: string,
): {
  npm: string;
  options: Record<string, unknown>;
} {
  const key = apiKey || "not-required";
  switch (protocol) {
    case "openai_responses":
      return {
        npm: "@ai-sdk/openai",
        options: { baseURL: `${baseUrl}/v1`, apiKey: key },
      };
    case "anthropic_messages":
      return {
        npm: "@ai-sdk/anthropic",
        options: { baseURL: `${baseUrl}/v1`, apiKey: key },
      };
    case "openai_chat":
      return {
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: `${baseUrl}/v1`, apiKey: key },
      };
    case "google_vertex":
      // apiKey selects Vertex express mode; Aperture rewrites the placeholder project and region.
      return {
        npm: "@ai-sdk/google-vertex",
        options: {
          baseURL: `${baseUrl}/v1/projects/_aperture_auto_vertex_project_id_/locations/_aperture_auto_vertex_region_/publishers/google`,
          apiKey: key,
        },
      };
    case "google_vertex_anthropic":
      return {
        npm: "@ai-sdk/google-vertex/anthropic",
        options: {
          baseURL: `${baseUrl}/v1/projects/_aperture_auto_vertex_project_id_/locations/_aperture_auto_vertex_region_/publishers/anthropic/models`,
          apiKey: key,
          generateAuthToken: async () => key,
        },
      };
    case "bedrock":
      // Generated provider IDs bypass OpenCode's built-in Bedrock loader, so configure the SDK directly.
      return {
        npm: "@ai-sdk/amazon-bedrock",
        options: apiKey
          ? { baseURL: `${baseUrl}/bedrock`, region: "us-east-1", apiKey }
          : {
              baseURL: `${baseUrl}/bedrock`,
              region: "us-east-1",
              accessKeyId: "not-needed",
              secretAccessKey: "not-needed",
            },
      };
    case "gemini_generate_content":
      return {
        npm: "@ai-sdk/google",
        options: { baseURL: `${baseUrl}/v1beta`, apiKey: key },
      };
  }
}

function getCatalogReasoningVariants(
  model: ModelsDevModel,
): Record<string, Record<string, unknown>> | undefined {
  const effort = model.reasoning_options?.find(
    (option) => option.type === "effort",
  );
  const values = effort?.values
    ?.map((value) => value?.trim() ?? "")
    .filter((value) => value.length > 0 && value !== "null");

  if (!values || values.length === 0) {
    return undefined;
  }

  return Object.fromEntries(
    values.map((value) => [value, { reasoningEffort: value }]),
  );
}

function getModelsDevDefaults(
  entry: CatalogEntry,
): Omit<ApertureModelConfig, "id" | "name"> {
  const defaults: Omit<ApertureModelConfig, "id" | "name"> = {
    family: entry.model.family,
    release_date: entry.model.release_date,
    attachment: entry.model.attachment,
    status: entry.inferred ? undefined : entry.model.status,
    cost: entry.inferred ? undefined : entry.model.cost,
    limit: entry.model.limit,
    reasoning: entry.model.reasoning,
    temperature: entry.model.temperature,
    tool_call: entry.model.tool_call,
    modalities: entry.model.modalities,
    interleaved: entry.model.interleaved,
  };

  const variants = getCatalogReasoningVariants(entry.model);
  if (variants) {
    defaults.variants = variants;
  }

  return Object.fromEntries(
    Object.entries(defaults).filter(([, value]) => value !== undefined),
  ) as Omit<ApertureModelConfig, "id" | "name">;
}

function getModelDefaults(
  model: ApertureModel,
  catalog?: ModelsDevCatalog,
  providers?: Map<string, ApertureProviderMetadata>,
): ModelDefaultsResult {
  const routeProviderID = getProviderGroup(model, providers).routeProviderID;
  const apertureProvider = routeProviderID
    ? providers?.get(routeProviderID)
    : undefined;
  const modelsDevEntry = findModelsDevEntry(model, catalog, apertureProvider);
  if (modelsDevEntry) {
    return {
      defaults: getModelsDevDefaults(modelsDevEntry),
      matchedModelsDev: true,
    };
  }

  return {
    defaults: {
      limit: {
        context: 128_000,
        output: 8_192,
      },
      reasoning: false,
      temperature: true,
      tool_call: true,
      modalities: {
        input: ["text"],
        output: ["text"],
      },
      interleaved: {
        field: "reasoning_content",
      },
    },
    matchedModelsDev: false,
  };
}

// ponytail: defaults never set options/headers, so only limit/modalities/cost/interleaved need merging
function mergeModelConfig(
  defaults: Omit<ApertureModelConfig, "id" | "name">,
  existing: ApertureModelConfig = {},
): ApertureModelConfig {
  const limit =
    defaults.limit || existing.limit
      ? {
          context: existing.limit?.context ?? defaults.limit?.context ?? 0,
          input: existing.limit?.input ?? defaults.limit?.input,
          output: existing.limit?.output ?? defaults.limit?.output ?? 0,
        }
      : undefined;
  const modalities =
    defaults.modalities || existing.modalities
      ? {
          input: existing.modalities?.input ??
            defaults.modalities?.input ?? ["text"],
          output: existing.modalities?.output ??
            defaults.modalities?.output ?? ["text"],
        }
      : undefined;
  const cost =
    defaults.cost || existing.cost
      ? ({
          ...defaults.cost,
          ...existing.cost,
          ...(defaults.cost?.context_over_200k ||
          existing.cost?.context_over_200k
            ? {
                context_over_200k: {
                  ...defaults.cost?.context_over_200k,
                  ...existing.cost?.context_over_200k,
                },
              }
            : {}),
        } as ModelCost)
      : undefined;

  return {
    ...defaults,
    ...existing,
    ...(limit ? { limit } : {}),
    ...(cost ? { cost } : {}),
    ...(modalities ? { modalities } : {}),
    ...(defaults.interleaved || existing.interleaved
      ? {
          interleaved: existing.interleaved ?? defaults.interleaved,
        }
      : {}),
    ...(defaults.variants || existing.variants
      ? {
          variants: {
            ...defaults.variants,
            ...existing.variants,
          },
        }
      : {}),
  };
}

/**
 * Poll the models endpoint until the set of model IDs stabilizes (two
 * consecutive fetches return the same IDs) or the deadline is exceeded.
 * Transient fetch errors are retried within the deadline.
 */
async function waitForStableModels(
  baseUrl: string,
  apiKey: string,
  logger: Logger,
  {
    pollIntervalMs = STARTUP_POLL_INTERVAL_MS,
    deadlineMs = STARTUP_MODEL_STABILIZATION_DEADLINE_MS,
    fetchTimeoutMs = STARTUP_FETCH_TIMEOUT_MS,
    minFetchTimeoutMs = STARTUP_MIN_FETCH_TIMEOUT_MS,
  } = {},
): Promise<{
  models: ApertureModel[];
  providers: Map<string, ApertureProviderMetadata>;
  providersDegraded: boolean;
}> {
  const deadline = Date.now() + deadlineMs;
  let previousIds: string | undefined;
  let lastGoodResult: ApertureModel[] = [];
  let lastGoodProviders = new Map<string, ApertureProviderMetadata>();
  let lastGoodProvidersDegraded = false;
  let sawSuccessfulFetch = false;
  let lastError: unknown;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining < minFetchTimeoutMs && lastGoodResult.length > 0) {
      return {
        models: lastGoodResult,
        providers: lastGoodProviders,
        providersDegraded: lastGoodProvidersDegraded,
      };
    }

    try {
      const { models, providers, providersDegraded } = await fetchDiscovery(
        baseUrl,
        apiKey,
        logger,
        Math.min(remaining, fetchTimeoutMs),
      );
      const ids = models
        .map((model) => getModelProviderKey(model, providers))
        .sort()
        .join("\n");

      lastGoodResult = models;
      lastGoodProviders = providers;
      lastGoodProvidersDegraded = providersDegraded;
      sawSuccessfulFetch = true;

      if (ids === previousIds) {
        return {
          models,
          providers,
          providersDegraded,
        };
      }
      previousIds = ids;
    } catch (error) {
      lastError = error;
      // Transient error — retry until deadline.
    }

    if (Date.now() + pollIntervalMs >= deadline && lastGoodResult.length > 0) {
      return {
        models: lastGoodResult,
        providers: lastGoodProviders,
        providersDegraded: lastGoodProvidersDegraded,
      };
    }

    const delay = Math.min(pollIntervalMs, deadline - Date.now());
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  }

  if (!sawSuccessfulFetch && lastError) {
    throw lastError;
  }

  return {
    models: lastGoodResult,
    providers: lastGoodProviders,
    providersDegraded: lastGoodProvidersDegraded,
  };
}

async function fetchDiscovery(
  baseUrl: string,
  apiKey: string,
  logger: Logger,
  timeoutMs: number,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const [{ providers, degraded }, rows] = await Promise.all([
      fetchApertureProviders(baseUrl, apiKey, logger, controller.signal),
      fetchApertureModels(baseUrl, apiKey, logger, controller.signal),
    ]);
    const models = new Map<string, ApertureModel>();
    for (const model of rows)
      models.set(getModelProviderKey(model, providers), model);
    return {
      models: Array.from(models.values()),
      providers,
      providersDegraded: degraded,
    };
  } finally {
    clearTimeout(timer);
    // A failed model request may have left provider discovery in progress.
    controller.abort();
  }
}

async function fetchApertureProviders(
  baseUrl: string,
  apiKey: string,
  logger: Logger,
  signal: AbortSignal,
): Promise<ApertureProviderFetchResult> {
  const url = `${baseUrl}/api/providers`;
  try {
    const response = await fetch(url, {
      signal,
      headers: apiKey
        ? {
            Authorization: `Bearer ${apiKey}`,
          }
        : undefined,
    });
    if (!response.ok) {
      logger.warn(
        `[TailscaleAperture] Aperture API request failed: GET /api/providers ${response.status} ${response.statusText}`,
      );
      return { providers: new Map(), degraded: true };
    }

    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) throw new Error("Invalid Aperture provider list");
    const providers = new Map<string, ApertureProviderMetadata>();
    let skipped = 0;
    for (const row of rows) {
      const provider = apertureProvider.safeParse(row);
      if (provider.success) providers.set(provider.data.id, provider.data);
      else skipped++;
    }
    if (skipped)
      logger.warn(
        `[TailscaleAperture] Skipped ${skipped} invalid Aperture provider entries`,
      );
    return { providers, degraded: skipped > 0 };
  } catch (error) {
    logger.warn(
      "[TailscaleAperture] Aperture API request failed: GET /api/providers",
      error,
    );
    return { providers: new Map(), degraded: true };
  }
}

async function fetchApertureModels(
  baseUrl: string,
  apiKey: string,
  logger: Logger,
  signal: AbortSignal,
): Promise<ApertureModel[]> {
  const url = `${baseUrl}/v1/models`;
  try {
    const response = await fetch(url, {
      signal,
      headers: apiKey
        ? {
            Authorization: `Bearer ${apiKey}`,
          }
        : undefined,
    });
    if (!response.ok) {
      logger.warn(
        `[TailscaleAperture] Aperture API request failed: GET /v1/models ${response.status} ${response.statusText}`,
      );
      throw new Error(
        `Failed to fetch models: ${response.status} ${response.statusText}`,
      );
    }

    const data = (await response.json()).data ?? [];
    if (!Array.isArray(data)) throw new Error("Invalid Aperture model list");
    const models: ApertureModel[] = [];
    let skipped = 0;
    for (const row of data) {
      const model = apertureModel.safeParse(row);
      if (model.success) models.push(model.data);
      else skipped++;
    }
    if (skipped)
      logger.warn(
        `[TailscaleAperture] Skipped ${skipped} invalid Aperture model entries`,
      );
    return models;
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        error.message.startsWith("Failed to fetch models:")
      )
    ) {
      logger.warn(
        "[TailscaleAperture] Aperture API request failed: GET /v1/models",
        error,
      );
    }
    throw error;
  }
}

function parseModelsDevCatalog(
  value: unknown,
  logger: Logger,
): ModelsDevCatalog | undefined {
  const root = catalogRecord.safeParse(value);
  if (!root.success) {
    logger.warn(
      "[TailscaleAperture] Invalid Models.dev catalog; using model defaults",
    );
    return undefined;
  }

  const catalog: ModelsDevCatalog = {
    providers: new Map(),
    byModel: new Map(),
  };
  let skipped = 0;
  for (const [providerID, value] of Object.entries(root.data)) {
    const provider = catalogProvider.safeParse(value);
    if (!provider.success) {
      skipped++;
      continue;
    }
    const indexed: ModelsDevProvider = {
      models: new Map(),
      normalized: new Map(),
      canonical: new Map(),
    };
    catalog.providers.set(providerID, indexed);
    for (const [modelID, value] of Object.entries(provider.data.models)) {
      const model = parseCatalogModel(value);
      if (!model) {
        skipped++;
        continue;
      }
      const normalized = normalizeModelLookup(modelID);
      indexed.models.set(modelID, model);
      indexValue(indexed.normalized, normalized, model);
      if (model.canonical_model_id)
        indexValue(indexed.canonical, model.canonical_model_id, model);
      indexValue(catalog.byModel, normalized, model);
      if (normalized !== modelID) indexValue(catalog.byModel, modelID, model);
    }
  }
  if (skipped)
    logger.warn(
      `[TailscaleAperture] Skipped ${skipped} invalid Models.dev entries; using model defaults where needed`,
    );
  return catalog;
}

async function readModelsDevCatalog(
  path: string,
  logger: Logger,
): Promise<ModelsDevCatalog | undefined> {
  try {
    const content = await readFile(path, "utf-8");
    return parseModelsDevCatalog(JSON.parse(content), logger);
  } catch (error) {
    logger.warn(
      `[TailscaleAperture] Failed to read Models.dev catalog from ${path}:`,
      error,
    );
    return undefined;
  }
}

async function fetchModelsDevCatalog(
  url: string,
  logger: Logger,
  timeoutMs = MODELS_DEV_FETCH_TIMEOUT_MS,
): Promise<ModelsDevCatalog | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const baseUrl = url.replace(/\/+$/, "");

  try {
    const endpoint = /\.json(?:[?#]|$)/i.test(baseUrl)
      ? baseUrl
      : `${baseUrl}/api.json`;
    const response = await fetch(endpoint, {
      signal: controller.signal,
      headers: {
        "User-Agent": "opencode-plugin-tsaperture",
      },
    });
    if (!response.ok) {
      logger.warn(
        `[TailscaleAperture] Models.dev request failed: GET /api.json ${response.status} ${response.statusText}`,
      );
      return undefined;
    }

    return parseModelsDevCatalog(await response.json(), logger);
  } catch (error) {
    logger.warn(
      "[TailscaleAperture] Models.dev request failed: GET /api.json",
      error,
    );
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function loadModelsDevCatalog(
  config: ApertureConfig,
  logger: Logger,
): Promise<ModelsDevCatalog | undefined> {
  if (config.disableModelsDev) {
    logger.info("[TailscaleAperture] Models.dev enrichment disabled");
    return undefined;
  }

  const path = config.modelsDevPath || process.env.OPENCODE_MODELS_PATH;
  if (path) {
    return readModelsDevCatalog(path, logger);
  }

  const disableFetch = process.env.OPENCODE_DISABLE_MODELS_FETCH?.trim();
  if (disableFetch && /^(1|true|yes|on)$/i.test(disableFetch)) {
    logger.info("[TailscaleAperture] Models.dev fetch disabled");
    return undefined;
  }

  const url =
    config.modelsDevUrl ||
    process.env.OPENCODE_MODELS_URL ||
    "https://models.dev";
  return fetchModelsDevCatalog(url, logger);
}

function getOpenCodeConfigDirs(): string[] {
  const home = homedir();
  const dirs: string[] = [];

  if (platform === "win32") {
    dirs.push(
      join(process.env.APPDATA || process.env.LOCALAPPDATA || home, "opencode"),
    );
  } else if (platform === "darwin") {
    const xdgConfig = process.env.XDG_CONFIG_HOME;
    if (xdgConfig) {
      dirs.push(join(xdgConfig, "opencode"));
    }
    dirs.push(join(home, ".config", "opencode"));
    dirs.push(join(home, "Library", "Application Support", "opencode"));
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME;
    if (xdgConfig) {
      dirs.push(join(xdgConfig, "opencode"));
    }
    dirs.push(join(home, ".config", "opencode"));
  }

  return dirs;
}

type Logger = {
  warn: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
  info: (message: string, ...args: unknown[]) => void;
  debug: (message: string, ...args: unknown[]) => void;
};

async function loadApertureConfig(logger: Logger): Promise<ApertureConfig> {
  for (const configDir of getOpenCodeConfigDirs()) {
    const configPath = join(configDir, "aperture.json");
    try {
      const content = await readFile(configPath, "utf-8");
      logger.info(`[TailscaleAperture] Loaded config from ${configPath}`);
      return JSON.parse(content) as ApertureConfig;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn(`[TailscaleAperture] Failed to read ${configPath}:`, error);
      }
    }
  }

  return {};
}

export const TailscaleAperturePlugin: Plugin = async (input, options) => {
  const client = input.client;

  function writeLog(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    args: unknown[],
  ): void {
    client.app
      .log({
        body: {
          service: "TailscaleAperture",
          level,
          message,
          extra:
            args.length > 0
              ? {
                  args: args.map((a) =>
                    a instanceof Error ? a.stack || a.message : String(a),
                  ),
                }
              : undefined,
        },
      })
      .catch(() => {});
  }

  const logger: Logger = {
    info: (message, ...args) => writeLog("info", message, args),
    warn: (message, ...args) => writeLog("warn", message, args),
    error: (message, ...args) => writeLog("error", message, args),
    debug: (message, ...args) => writeLog("debug", message, args),
  };

  const require = createRequire(import.meta.url);
  const pkg = require("../package.json") as { name: string; version: string };
  logger.info(`[TailscaleAperture] ${pkg.name} v${pkg.version}`);

  const pendingToasts: Array<{ variant: ToastVariant; message: string }> = [];
  let tuiReady = false;
  let readinessTimer: NodeJS.Timeout | undefined;

  async function flushToasts(): Promise<void> {
    if (!tuiReady) {
      return;
    }

    while (true) {
      const toast = pendingToasts.shift();
      if (!toast) {
        break;
      }
      try {
        const result = await client.tui.showToast({
          body: {
            title: "Tailscale Aperture",
            message: toast.message,
            variant: toast.variant,
            duration: 10_000,
          },
          query: {
            directory: input.directory,
          },
        });
        if (result.error) {
          logger.warn(
            `[TailscaleAperture] Failed to show opencode toast: ${JSON.stringify(result.error)}`,
          );
        }
      } catch (error) {
        logger.warn(
          "[TailscaleAperture] Failed to show opencode toast:",
          error,
        );
      }
    }
  }

  function showMessage(variant: ToastVariant, message: string): void {
    pendingToasts.push({ variant, message });
    void flushToasts();
  }

  function markTuiReady(connected: boolean): void {
    if (tuiReady) return;
    // Embedded v1 terminals can subscribe after config and omit server.connected.
    if (!connected) {
      readinessTimer ??= setTimeout(() => markTuiReady(true), 3_000).unref();
      return;
    }
    clearTimeout(readinessTimer);
    tuiReady = true;
    void flushToasts();
  }

  return createApertureHooks(options, logger, "v1", showMessage, markTuiReady);
};

async function createApertureHooks(
  options: PluginOptions | undefined,
  logger: Logger,
  host: "v1" | "v2",
  showMessage: (variant: ToastVariant, message: string) => void = () => {},
  markTuiReady: (connected: boolean) => void = () => {},
): Promise<Hooks> {
  const fileConfig = await loadApertureConfig(logger);
  const rawBaseUrl =
    (options?.baseUrl as string) ||
    process.env.APERTURE_BASE_URL ||
    fileConfig.baseUrl;
  const apiKey =
    (options?.apiKey as string | undefined) ??
    process.env.APERTURE_API_KEY ??
    fileConfig.apiKey ??
    "";
  const openCodeClient = process.env.OPENCODE_CLIENT || "cli";
  const modelsDevConfig: ApertureConfig = {
    ...fileConfig,
    modelsDevUrl:
      (options?.modelsDevUrl as string | undefined) ?? fileConfig.modelsDevUrl,
    modelsDevPath:
      (options?.modelsDevPath as string | undefined) ??
      fileConfig.modelsDevPath,
    disableModelsDev:
      (options?.disableModelsDev as boolean | undefined) ??
      fileConfig.disableModelsDev,
  };

  if (!rawBaseUrl) {
    const message =
      "No baseUrl configured. Set APERTURE_BASE_URL, add baseUrl to plugin options, or create aperture.json in opencode config directory.";
    logger.warn(`[TailscaleAperture] ${message}`);
    showMessage("error", message);
    return {
      config: async () => {
        markTuiReady(false);
      },
      event: async ({ event }) => {
        if (event.type === "server.connected") {
          markTuiReady(true);
        }
      },
    };
  }

  if (!apiKey) {
    logger.info(
      "[TailscaleAperture] No API key configured. This may be okay if you don't use authorization.",
    );
  }

  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  let discoveredModels: ApertureModel[] = [];
  let discoveredProviders = new Map<string, ApertureProviderMetadata>();
  let providerMetadataDegraded = false;
  let providerMetadataWarningShown = false;
  let modelsDevCatalog: ModelsDevCatalog | undefined;
  let modelsLoaded = false;
  let modelLoadPromise: Promise<ApertureModel[]> | undefined;
  const warnedModelsDevFallbacks = new Set<string>();
  const openCodeSessionProviderIDs = new Set<string>();

  function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function formatDuration(ms: number | undefined): string {
    return ms === undefined ? "unknown" : `${ms}ms`;
  }

  function warnProviderMetadataDegraded(): void {
    if (!providerMetadataDegraded || providerMetadataWarningShown) {
      return;
    }

    providerMetadataWarningShown = true;
    const message =
      "Some Aperture provider metadata is missing or invalid. Affected models may use the wrong protocol.";
    logger.warn(`[TailscaleAperture] ${message}`);
    showMessage("error", message);
  }

  async function loadModels(refresh = false): Promise<ApertureModel[]> {
    if (!refresh && modelsLoaded) {
      return discoveredModels;
    }

    if (modelLoadPromise) return modelLoadPromise;

    const discovery = modelsLoaded
      ? fetchDiscovery(baseUrl, apiKey, logger, INTERACTIVE_FETCH_TIMEOUT_MS)
      : waitForStableModels(baseUrl, apiKey, logger);
    modelLoadPromise = discovery
      .then((result) => {
        discoveredModels = result.models;
        discoveredProviders = result.providers;
        providerMetadataDegraded = result.providersDegraded;
        modelsLoaded = true;
        warnProviderMetadataDegraded();
        return discoveredModels;
      })
      .finally(() => {
        modelLoadPromise = undefined;
      });

    return modelLoadPromise;
  }

  function mutateConfig(config: Config): number {
    config.provider ??= {};
    openCodeSessionProviderIDs.clear();

    if (discoveredModels.length === 0) {
      return 0;
    }

    const hadBaseProvider = Object.hasOwn(config.provider, "aperture");
    const baseProvider = config.provider.aperture ?? {};
    const modelsByProvider = new Map<
      string,
      {
        group: ApertureProviderGroup;
        models: ApertureModel[];
      }
    >();

    for (const model of discoveredModels) {
      const group = getProviderGroup(model, discoveredProviders);
      const existingGroup = modelsByProvider.get(group.id);
      if (existingGroup) {
        existingGroup.models.push(model);
      } else {
        modelsByProvider.set(group.id, {
          group,
          models: [model],
        });
      }
    }

    for (const { group, models } of modelsByProvider.values()) {
      if (requiresOpenCodeSessionHeader(group.routeProviderID)) {
        openCodeSessionProviderIDs.add(group.id);
      }

      const existingProvider = config.provider[group.id] ?? {};
      const modelsObj: Record<string, ApertureModelConfig> = Object.assign(
        Object.create(null),
        existingProvider.models,
      );
      const configuredApiKey =
        existingProvider.options?.apiKey ??
        baseProvider.options?.apiKey ??
        apiKey;
      const sdk = getProviderSDKConfig(
        group.protocol,
        baseUrl,
        typeof configuredApiKey === "string" ? configuredApiKey : apiKey,
      );

      config.provider[group.id] = {
        ...baseProvider,
        ...existingProvider,
        npm:
          existingProvider.npm ??
          (group.protocol === "openai_chat" ||
          group.protocol === "openai_responses"
            ? baseProvider.npm
            : undefined) ??
          sdk.npm,
        name: existingProvider.name ?? group.name,
        options: {
          ...baseProvider.options,
          ...existingProvider.options,
          ...sdk.options,
        },
        models: modelsObj,
      };

      for (const model of models) {
        const existingModel = modelsObj[model.id] ?? {};
        const routeModelID = getApertureRouteModelID(
          model,
          discoveredProviders,
        );
        const modelDefaults = getModelDefaults(
          model,
          modelsDevCatalog,
          discoveredProviders,
        );
        if (
          !modelDefaults.matchedModelsDev &&
          !warnedModelsDevFallbacks.has(routeModelID)
        ) {
          warnedModelsDevFallbacks.add(routeModelID);
          logger.warn(
            `[TailscaleAperture] Model ${routeModelID} could not be matched to Models.dev specs; using conservative defaults`,
          );
        }

        const merged = mergeModelConfig(modelDefaults.defaults, existingModel);
        if (host === "v1" && merged.cost?.tiers) {
          // The v1 config schema only supports a single 200k context tier.
          const { tiers, ...cost } = merged.cost;
          const threshold = tiers.find((row) => row.tier.size === 200_000);
          if (threshold && !cost.context_over_200k) {
            const { tier: _, ...prices } = threshold;
            cost.context_over_200k = prices;
          }
          merged.cost = cost;
        }
        modelsObj[model.id] = {
          ...merged,
          // Gemini builds its models/ resource path from the upstream model ID.
          id:
            existingModel.id ??
            (group.protocol === "gemini_generate_content"
              ? model.id
              : routeModelID),
          name: existingModel.name ?? model.id,
        };
      }
    }

    for (const providerID of Object.keys(config.provider)) {
      if (
        providerID.startsWith("aperture-") &&
        !modelsByProvider.has(providerID)
      ) {
        delete config.provider[providerID];
      }
    }

    const hasDefaultGroup = modelsByProvider.has("aperture");
    if (!hasDefaultGroup && !hadBaseProvider) {
      delete config.provider.aperture;
    }

    return modelsByProvider.size;
  }

  function countProviderGroups(models: ApertureModel[]): number {
    return new Set(
      models.map((model) => getProviderGroup(model, discoveredProviders).id),
    ).size;
  }

  async function loadModelsOnStartup(): Promise<void> {
    try {
      await loadModels(false);
      if (discoveredModels.length === 0) {
        logger.warn("[TailscaleAperture] No models found");
        showMessage("warning", `No Aperture models found at ${baseUrl}`);
        return;
      }

      logger.info(
        `[TailscaleAperture] Discovered ${discoveredModels.length} models from ${baseUrl}`,
      );
      const providerGroupCount = countProviderGroups(discoveredModels);
      logger.info(
        `[TailscaleAperture] Registered ${providerGroupCount} Aperture provider groups for ${discoveredModels.length} discovered models`,
      );
      showMessage(
        "success",
        `Registered ${discoveredModels.length} Aperture models across ${providerGroupCount} provider groups`,
      );
    } catch (error) {
      const errmsg = formatError(error);
      logger.error("[TailscaleAperture] Failed to register models:", error);
      showMessage("error", errmsg);
    }
  }

  const startupStartedAt = Date.now();
  let startupModelsDurationMs: number | undefined;
  let startupModelsDevDurationMs: number | undefined;

  const startupModels = (async () => {
    const startedAt = Date.now();
    try {
      await loadModelsOnStartup();
    } finally {
      startupModelsDurationMs = Date.now() - startedAt;
      logger.info(
        `[TailscaleAperture] Startup step Aperture model discovery finished in ${formatDuration(startupModelsDurationMs)}`,
      );
    }
  })();

  const startupModelsDevCatalog = (async () => {
    const startedAt = Date.now();
    try {
      const catalog = await loadModelsDevCatalog(modelsDevConfig, logger);
      modelsDevCatalog = catalog;
      if (catalog) {
        logger.info(
          `[TailscaleAperture] Loaded Models.dev catalog with ${catalog.providers.size} providers`,
        );
      }
      return catalog;
    } finally {
      startupModelsDevDurationMs = Date.now() - startedAt;
      logger.info(
        `[TailscaleAperture] Startup step Models.dev catalog load finished in ${formatDuration(startupModelsDevDurationMs)}`,
      );
    }
  })();

  return {
    config: async (config: Config) => {
      const configWaitStartedAt = Date.now();
      try {
        await Promise.all([startupModels, startupModelsDevCatalog]);
        // A later tool refresh can recover from a failed startup.
        if (!modelsLoaded) return;
        const configWaitDurationMs = Date.now() - configWaitStartedAt;
        const startupDurationMs = Date.now() - startupStartedAt;
        logger.info(
          `[TailscaleAperture] Startup finished in ${formatDuration(startupDurationMs)} (Aperture models: ${formatDuration(startupModelsDurationMs)}, Models.dev catalog: ${formatDuration(startupModelsDevDurationMs)}, config wait: ${formatDuration(configWaitDurationMs)})`,
        );
        mutateConfig(config);
      } catch (error) {
        logger.error("[TailscaleAperture] Failed to register models:", error);
        showMessage("error", formatError(error));
      } finally {
        markTuiReady(false);
      }
    },

    event: async ({ event }) => {
      if (event.type === "server.connected") {
        markTuiReady(true);
      }
    },

    "chat.headers": async ({ sessionID, model, message }, output) => {
      if (openCodeSessionProviderIDs.has(model.providerID)) {
        const present = new Set(
          Object.keys(output.headers).map((name) => name.toLowerCase()),
        );
        for (const [name, value] of Object.entries({
          "x-opencode-session": sessionID,
          "x-opencode-request": message.id,
          "x-opencode-client": openCodeClient,
        })) {
          if (!present.has(name)) output.headers[name] = value;
        }
      }
    },

    tool: {
      list_aperture_models: tool({
        description: "List available models from Tailscale Aperture",
        args: {
          refresh: tool.schema
            .boolean()
            .optional()
            .describe(
              "Refresh the cached Aperture model list before returning it",
            ),
        },
        async execute(args) {
          try {
            const models = await loadModels(args.refresh ?? false);
            return JSON.stringify(
              {
                models,
                count: models.length,
              },
              null,
              2,
            );
          } catch (error) {
            return JSON.stringify({ error: String(error) });
          }
        },
      }),

      get_aperture_model: tool({
        description: "Get details for a specific Aperture model",
        args: {
          modelId: tool.schema
            .string()
            .describe("Provider-qualified route ID or unique model ID"),
          refresh: tool.schema
            .boolean()
            .optional()
            .describe(
              "Refresh the cached Aperture model list before looking up the model",
            ),
        },
        async execute(args) {
          try {
            const models = await loadModels(args.refresh ?? false);
            const routes = models.filter(
              (model) =>
                model.id !== args.modelId &&
                getApertureRouteModelID(model) === args.modelId,
            );
            const matches = routes.length
              ? routes
              : models.filter((model) => model.id === args.modelId);
            if (matches.length > 1) {
              return JSON.stringify({
                error: `Model ${args.modelId} is ambiguous`,
                candidates: matches.map((model) =>
                  getApertureRouteModelID(model),
                ),
              });
            }
            const [model] = matches;
            if (!model) {
              return JSON.stringify({
                error: `Model ${args.modelId} not found`,
              });
            }
            return JSON.stringify({ model }, null, 2);
          } catch (error) {
            return JSON.stringify({ error: String(error) });
          }
        },
      }),
    },
  };
}

export default {
  id: discoveryStatus.id,
  server: TailscaleAperturePlugin,
  async setup(context) {
    const logger: Logger = {
      info: (message, ...args) => console.error(message, ...args),
      warn: (message, ...args) => console.error(message, ...args),
      error: (message, ...args) => console.error(message, ...args),
      debug: () => {},
    };
    let startupError: string | null = null;
    const config: Config = {};
    const configured = createApertureHooks(
      context.options,
      logger,
      "v2",
      (variant, message) => {
        if (variant === "error") startupError = message;
      },
    ).then((hooks) => hooks.config?.(config));
    const status = await context.rpc.register(discoveryStatus, {
      startupError: async () => {
        await configured;
        return startupError;
      },
    });
    await configured;
    await context.provider.transform((providers) => {
      for (const [providerID, provider] of Object.entries(
        config.provider ?? {},
      )) {
        const existingProvider = providers.get(providerID);
        const npm = provider.npm ?? "@ai-sdk/openai-compatible";
        const vertexMessages = npm === "@ai-sdk/google-vertex/anthropic";
        providers.update(providerID, (draft) => {
          if (draft.name === providerID)
            draft.name = provider.name ?? draft.name;
          if (!existingProvider) draft.activation = "enabled";
          draft.package ||= vertexMessages
            ? "@opencode/ai/providers/google-vertex-messages"
            : npm.startsWith("aisdk:")
              ? npm
              : `aisdk:${npm}`;
          const { generateAuthToken: _, ...settings } = {
            ...provider.options,
            ...draft.settings,
          };
          if (
            draft.package === "@opencode/ai/providers/google-vertex-messages"
          ) {
            const { apiKey, ...rest } = settings;
            draft.settings = {
              ...rest,
              accessToken: rest.accessToken ?? apiKey,
            };
          } else draft.settings = settings;
        });
        for (const [modelID, model] of Object.entries(provider.models ?? {})) {
          const isNew = !providers.get(providerID)?.models.has(modelID);
          providers.models.update(providerID, modelID, (draft) => {
            const target = draft as unknown as V2ModelDraft;
            applyV2Model(target, modelID, model, isNew);
          });
        }
      }
    });
    const controller = new AbortController();
    void followV2Variants(context, config, controller.signal).catch((error) => {
      if (!controller.signal.aborted)
        logger.error(
          "[TailscaleAperture] Failed to register model variants",
          error,
        );
    });
    // Async discovery can finish after the host's initial provider batch has flushed.
    await context.provider.reload();
    return () => {
      controller.abort();
      return status.dispose();
    };
  },
} satisfies PluginModule & PluginV2.Plugin;

// OpenCode installs user model overrides after plugin setup. Register the
// variant transform after the provider batch so it sees the final SDK.
async function followV2Variants(
  context: PluginV2.Context,
  config: Config,
  signal: AbortSignal,
): Promise<void> {
  const targets = Object.entries(config.provider ?? {}).flatMap(
    ([providerID, provider]) => {
      const definitions: Record<string, ApertureModelConfig> =
        provider.models ?? {};
      return Object.entries(definitions)
        .filter(([, model]) => model.variants)
        .map(([id, model]) => ({ providerID, id, model }));
    },
  );
  if (!targets.length) return;
  const register = () =>
    context.model.transform((models) => {
      for (const { providerID, id, model } of targets) {
        if (!models.get(providerID, id)) continue;
        const sdk = models.provider.get(providerID)?.provider.package;
        models.update(providerID, id, (draft) => {
          addV2Variants(
            draft as unknown as V2ModelDraft,
            model,
            draft.package ?? sdk,
          );
        });
      }
    });
  const updates = context.event.subscribe({
    types: ["provider.updated"],
    signal,
  });
  let registration: Awaited<ReturnType<typeof register>> | undefined;
  try {
    for await (const _ of updates) {
      if (signal.aborted) break;
      // A config reload may have replaced the host's model transform.
      const previous = registration;
      registration = await register();
      await previous?.dispose();
    }
  } finally {
    await registration?.dispose();
  }
}

type V2ModelDraft = {
  modelID: string;
  name: string;
  family?: string;
  capabilities: {
    tools: boolean;
    input: string[];
    output: string[];
    temperature?: boolean;
  };
  limit: { context: number; input?: number; output: number };
  status: "active" | "alpha" | "beta" | "deprecated";
  enabled: boolean;
  time: { released: number };
  cost: Array<{
    tier?: { type: "context"; size: number };
    input: number;
    output: number;
    cache: { read: number; write: number };
  }>;
  variants: Array<{
    id: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
  }>;
};

function applyV2Model(
  model: V2ModelDraft,
  modelID: string,
  config: ApertureModelConfig,
  isNew: boolean,
): void {
  if (isNew || model.modelID === modelID) model.modelID = config.id ?? modelID;
  if (isNew || model.name === modelID) model.name = config.name ?? modelID;
  model.family ??= config.family;
  // OpenCode creates placeholder drafts even for a name-only config entry.
  // Fill the default fields independently before user model overlays run.
  const capabilities = model.capabilities;
  if (isNew || capabilities.tools !== false)
    capabilities.tools = config.tool_call ?? true;
  const { input, output } = capabilities;
  if (
    isNew ||
    !input.length ||
    (input.length === 2 && input[0] === "text" && input[1] === "image")
  )
    capabilities.input = [...(config.modalities?.input ?? ["text"])];
  if (isNew || !output.length || (output.length === 1 && output[0] === "text"))
    capabilities.output = [...(config.modalities?.output ?? ["text"])];
  capabilities.temperature ??= config.temperature;
  model.limit = {
    context:
      (isNew ? config.limit?.context : model.limit.context) ||
      config.limit?.context ||
      128_000,
    input: model.limit.input ?? config.limit?.input,
    output:
      (isNew ? config.limit?.output : model.limit.output) ||
      config.limit?.output ||
      8_192,
  };
  if (isNew || model.status === "active")
    model.status = config.status ?? "active";
  if (model.status === "deprecated") model.enabled = false;
  model.time.released ||= Date.parse(config.release_date ?? "") || 0;
  if (isNew || !model.cost.length) {
    const cost = config.cost;
    const tiers = cost?.tiers ?? [];
    const rates = (row?: ModelCost) => ({
      input: row?.input ?? 0,
      output: row?.output ?? 0,
      cache: { read: row?.cache_read ?? 0, write: row?.cache_write ?? 0 },
    });
    model.cost = [
      rates(cost),
      ...tiers.map((row) => ({ ...rates(row), tier: { ...row.tier } })),
    ];
    if (
      cost?.context_over_200k &&
      !tiers.some((row) => row.tier.size === 200_000)
    )
      model.cost.push({
        ...rates(cost.context_over_200k),
        tier: { type: "context", size: 200_000 },
      });
  }
}

function addV2Variants(
  model: V2ModelDraft,
  config: ApertureModelConfig,
  npm: string | undefined,
): void {
  const existingVariants = new Set(model.variants.map((variant) => variant.id));
  model.variants.push(
    ...Object.keys(config.variants ?? {})
      .filter((id) => !existingVariants.has(id))
      .flatMap((id) => {
        const body = getV2ReasoningBody(npm, id);
        return body ? [{ id, headers: {}, body }] : [];
      }),
  );
}

function getV2ReasoningBody(
  npm: string | undefined,
  effort: string,
): Record<string, unknown> | undefined {
  // V2 request bodies use wire fields, unlike v1's AI SDK option names.
  switch (npm?.replace(/^aisdk:/, "")) {
    case "@ai-sdk/openai":
    case "@opencode/ai/providers/openai":
      return { reasoning: { effort } };
    case "@ai-sdk/openai-compatible":
    case "@opencode/ai/providers/openai-compatible":
      return { reasoning_effort: effort };
    case "@ai-sdk/anthropic":
    case "@ai-sdk/google-vertex/anthropic":
    case "@opencode/ai/providers/anthropic":
    case "@opencode/ai/providers/google-vertex/messages":
    case "@opencode/ai/providers/google-vertex-messages":
      return { output_config: { effort } };
    case "@ai-sdk/google":
    case "@ai-sdk/google-vertex":
    case "@opencode/ai/providers/google":
    case "@opencode/ai/providers/google-vertex":
      return {
        generationConfig: { thinkingConfig: { thinkingLevel: effort } },
      };
    default:
      return undefined;
  }
}
