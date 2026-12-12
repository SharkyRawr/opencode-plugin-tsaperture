import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TailscaleAperturePlugin } from "../dist/index.js";

const input = {
  directory: "/tmp",
  client: {
    app: { log: async () => ({}) },
    tui: { showToast: async () => ({}) },
  },
};
const options = {
  baseUrl: "https://aperture.example",
  modelsDevUrl: "https://catalog.example",
  apiKey: "",
};
const makeModel = (provider, id = "sample") => ({
  id,
  object: "model",
  metadata: { provider },
});

test("route IDs remain distinct through discovery, grouping, and display-name changes", async (t) => {
  const ids = ["route-a", "route_a", "ROUTE-A", "route/a"];
  let name = "Shared name";
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/api/providers"))
      return Response.json(
        ids.map((id, index) => ({
          id,
          name,
          compatibility:
            index % 2 ? { anthropic_messages: true } : { openai_chat: true },
        })),
      );
    return Response.json({ data: ids.map((id) => makeModel({ id, name })) });
  });
  const hooks = await TailscaleAperturePlugin(input, {
    ...options,
    disableModelsDev: true,
  });
  const config = {};
  await hooks.config(config);
  assert.equal(
    JSON.parse(await hooks.tool.list_aperture_models.execute({})).count,
    ids.length,
  );
  const lookup = async (modelId) =>
    JSON.parse(await hooks.tool.get_aperture_model.execute({ modelId }));
  assert.deepEqual(
    (await lookup("sample")).candidates,
    ids.map((id) => `${id}/sample`),
  );
  assert.match((await lookup("missing")).error, /not found/);
  for (const [index, id] of ids.entries()) {
    assert.deepEqual(
      (await lookup(`${id}/sample`)).model,
      makeModel({ id, name }),
    );
    const provider = config.provider[`aperture-${encodeURIComponent(id)}`];
    assert.equal(provider.models.sample.id, `${id}/sample`);
    assert.equal(
      provider.npm,
      index % 2 ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible",
    );
  }
  name = "Renamed";
  await hooks.tool.list_aperture_models.execute({ refresh: true });
  const renamed = {};
  await hooks.config(renamed);
  assert.deepEqual(Object.keys(renamed.provider), Object.keys(config.provider));
  assert.ok(
    Object.values(renamed.provider).every(
      (provider) => provider.name === "Aperture/Renamed",
    ),
  );
});

test("an explicit empty plugin key disables inherited discovery authentication", async (t) => {
  const original = process.env.APERTURE_API_KEY;
  process.env.APERTURE_API_KEY = "test-inherited-key";
  t.after(() => {
    if (original === undefined) delete process.env.APERTURE_API_KEY;
    else process.env.APERTURE_API_KEY = original;
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(
      String(url).endsWith("/api/providers")
        ? []
        : { data: [makeModel({ id: "test", name: "Test" })] },
    );
  });
  const hooks = await TailscaleAperturePlugin(input, {
    ...options,
    disableModelsDev: true,
  });
  const config = {};
  await hooks.config(config);
  assert.equal(config.provider["aperture-test"].options.apiKey, "not-required");
});

test("catalog validation preserves good entries and falls back for invalid entries in HTTP and file catalogs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "aperture-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const valid = {
    id: "good",
    name: "Good",
    limit: { context: 64000, output: 2048 },
    reasoning: true,
  };
  let catalog = {
    brokenProvider: { models: null },
    catalog: {
      id: "catalog",
      name: "Catalog",
      models: {
        good: valid,
        brokenEffort: {
          id: "brokenEffort",
          name: "Bad effort",
          reasoning_options: [{ type: "effort", values: [1] }],
        },
        brokenLimit: {
          id: "brokenLimit",
          name: "Bad limit",
          limit: { context: "64000", output: 2048 },
        },
      },
    },
  };
  t.mock.method(globalThis, "fetch", async (url) => {
    if (new URL(url).hostname === "catalog.example")
      return Response.json(catalog);
    if (String(url).endsWith("/api/providers")) return Response.json([]);
    return Response.json({
      data: ["good", "brokenEffort", "brokenLimit"].map((id) =>
        makeModel({ id: "catalog", name: "Catalog" }, id),
      ),
    });
  });
  const path = join(directory, "catalog.json");
  await writeFile(path, JSON.stringify(catalog));
  for (const modelsDevPath of [undefined, path]) {
    const hooks = await TailscaleAperturePlugin(input, {
      ...options,
      modelsDevPath,
      disableModelsDev: false,
    });
    const config = {};
    await hooks.config(config);
    const models = config.provider["aperture-catalog"].models;
    assert.deepEqual(models.good.limit, {
      context: 64000,
      input: undefined,
      output: 2048,
    });
    assert.equal(models.good.reasoning, true);
    for (const id of ["brokenEffort", "brokenLimit"]) {
      assert.equal(models[id].limit.context, 128000);
      assert.equal(models[id].variants, undefined);
    }
  }
  catalog = [];
  const hooks = await TailscaleAperturePlugin(input, {
    ...options,
    disableModelsDev: false,
  });
  const config = {};
  await hooks.config(config);
  assert.equal(
    Object.keys(config.provider["aperture-catalog"].models).length,
    3,
  );
});

test("overlapping refreshes share a fetch and publish the provider and model list together", async (t) => {
  let refreshing = false;
  let providerRequests = 0;
  let modelRequests = 0;
  let fail = true;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/api/providers")) {
      if (refreshing) providerRequests++;
      return Response.json([
        {
          id: "route",
          compatibility: refreshing
            ? { openai_chat: true }
            : { anthropic_messages: true },
        },
      ]);
    }
    if (refreshing) {
      modelRequests++;
      if (fail) return new Response(null, { status: 503 });
    }
    return Response.json({
      data: [makeModel({ id: "route" }, refreshing ? "new" : "old")],
    });
  });
  const hooks = await TailscaleAperturePlugin(input, {
    ...options,
    disableModelsDev: true,
  });
  const currentProvider = async () => {
    const config = {};
    await hooks.config(config);
    return config.provider["aperture-route"];
  };
  const before = await currentProvider();
  refreshing = true;
  const list = hooks.tool.list_aperture_models;
  const lookup = hooks.tool.get_aperture_model;
  const failed = await Promise.all([
    list.execute({ refresh: true }),
    lookup.execute({ refresh: true, modelId: "old" }),
  ]);
  assert.ok(failed.every((value) => JSON.parse(value).error.includes("503")));
  assert.deepEqual([providerRequests, modelRequests], [1, 1]);
  assert.deepEqual(await currentProvider(), before);

  fail = false;
  assert.equal(
    JSON.parse(await lookup.execute({ refresh: true, modelId: "new" })).model
      .id,
    "new",
  );
  const after = await currentProvider();
  assert.equal(after.npm, "@ai-sdk/openai-compatible");
  assert.deepEqual(Object.keys(after.models), ["new"]);
});

test("discovery shares a deadline and skips malformed provider rows independently", async (t) => {
  const calls = [];
  const warnings = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ path: new URL(url).pathname, signal: init.signal });
    if (url.endsWith("/api/providers"))
      return Response.json([
        null,
        { id: 3 },
        { id: "   " },
        { id: "bad", compatibility: { openai_responses: "false" } },
        { id: " good ", compatibility: { anthropic_messages: true } },
      ]);
    return Response.json({
      data: ["bad", "good"].map((id) => makeModel({ id })),
    });
  });
  const hooks = await TailscaleAperturePlugin(
    {
      ...input,
      client: {
        ...input.client,
        app: {
          log: async ({ body }) => {
            if (body.level === "warn") warnings.push(body.message);
          },
        },
      },
    },
    { ...options, disableModelsDev: true },
  );
  const config = {};
  await hooks.config(config);
  assert.equal(calls.length, 4);
  for (const i of [0, 2]) {
    assert.equal(calls[i].path, "/api/providers");
    assert.equal(calls[i + 1].path, "/v1/models");
    assert.ok(calls[i].signal);
    assert.equal(calls[i].signal, calls[i + 1].signal);
  }
  assert.notEqual(calls[0].signal, calls[2].signal);
  assert.equal(config.provider["aperture-good"].npm, "@ai-sdk/anthropic");
  assert.equal(
    config.provider["aperture-bad"].npm,
    "@ai-sdk/openai-compatible",
  );
  assert.ok(
    warnings.some((message) =>
      message.includes("Skipped 4 invalid Aperture provider"),
    ),
  );
});

test("fetch flag accepts boolean strings and leaves local catalog access available", async (t) => {
  const previous = process.env.OPENCODE_DISABLE_MODELS_FETCH;
  t.after(() => {
    if (previous === undefined)
      delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
    else process.env.OPENCODE_DISABLE_MODELS_FETCH = previous;
  });
  const directory = await mkdtemp(join(tmpdir(), "aperture-v2-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "models.json");
  const catalog = {
    host: {
      id: "host",
      name: "Host",
      models: {
        sample: {
          id: "sample",
          name: "Sample",
          capabilities: {
            tools: { supported: false },
            reasoning: { supported: true, effort: ["low", "high"] },
            temperature: false,
          },
          api: {
            "chat-completions": {
              compatibility: { reasoning_field: "reasoning_details" },
            },
          },
          limit: { context: 32000, output: 2000 },
          modalities: {
            input: ["text", "image/png", "image/jpeg", "application/pdf"],
            output: ["text"],
          },
          cost: {
            text: {
              input: {
                price: 2,
                cache: { read: 1, write: { short: 4 } },
                overrides: [{ when: { context: { gt: 200000 } }, price: 5 }],
              },
              output: {
                price: 3,
                overrides: [{ when: { context: { gt: 200000 } }, price: 6 }],
              },
            },
          },
        },
      },
    },
  };
  await writeFile(path, JSON.stringify(catalog));
  const modelsDevUrl =
    "https://catalog.example/experimental/v2.0/api.json?type=chat";
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/api/providers")) return Response.json([]);
    if (url.endsWith("/v1/models"))
      return Response.json({ data: [makeModel({ id: "host" })] });
    urls.push(url);
    return Response.json(catalog);
  });
  for (const [flag, file, enabled] of [
    ["false", false, true],
    ["0", false, true],
    ["TRUE", false, false],
    ["1", false, false],
    ["1", true, true],
  ]) {
    process.env.OPENCODE_DISABLE_MODELS_FETCH = flag;
    const hooks = await TailscaleAperturePlugin(input, {
      ...options,
      modelsDevUrl,
      modelsDevPath: file ? path : "",
      disableModelsDev: false,
    });
    const config = {};
    await hooks.config(config);
    const model = config.provider["aperture-host"].models.sample;
    assert.equal(model.reasoning, enabled);
    if (!enabled) continue;
    assert.equal(model.tool_call, false);
    assert.equal(model.temperature, false);
    assert.equal(model.attachment, true);
    assert.deepEqual(model.modalities.input, ["text", "image", "pdf"]);
    assert.deepEqual(Object.keys(model.variants), ["low", "high"]);
    assert.deepEqual(model.interleaved, { field: "reasoning_details" });
    assert.equal(model.limit.context, 32000);
    assert.deepEqual(model.cost, {
      input: 2,
      output: 3,
      cache_read: 1,
      cache_write: 4,
      context_over_200k: { input: 5, output: 6, cache_read: 1, cache_write: 4 },
    });
  }
  assert.deepEqual(urls, [modelsDevUrl, modelsDevUrl]);
});
