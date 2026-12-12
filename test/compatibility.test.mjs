import assert from "node:assert/strict";
import { createRequire, findPackageJSON } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";
import plugin, { TailscaleAperturePlugin } from "../dist/index.js";
import {
  customModelAliases,
  customProviderCatalog,
} from "./model-identity-fixture.mjs";

// Same empty records and upsert semantics as OpenCode v2's ProviderEditor.
function createProviders() {
  const records = new Map();
  const editor = {
    get: (id) => records.get(id),
    update(id, update) {
      if (!records.has(id))
        records.set(id, {
          provider: { id, name: id, activation: "auto", package: "" },
          models: new Map(),
        });
      update(records.get(id).provider);
    },
    models: {
      update(providerID, id, update) {
        if (!records.has(providerID))
          records.set(providerID, {
            provider: {
              id: providerID,
              name: providerID,
              activation: "auto",
              package: "",
            },
            models: new Map(),
          });
        const models = records.get(providerID).models;
        if (!models.has(id))
          models.set(id, {
            id,
            modelID: id,
            providerID,
            name: id,
            capabilities: {
              tools: true,
              input: ["text", "image"],
              output: ["text"],
            },
            variants: [],
            time: { released: 0 },
            cost: [],
            status: "active",
            enabled: true,
            limit: { context: 200_000, output: 32_000 },
          });
        update(models.get(id));
      },
    },
  };
  return { editor, records };
}

// Host model overrides run after provider discovery and before model transforms.
function createTransforms() {
  let providers;
  let models;
  let reloaded = false;
  const published = Promise.withResolvers();

  return {
    hooks: {
      event: {
        async *subscribe({ types, signal }) {
          assert.deepEqual(types, ["provider.updated"]);
          await published.promise;
          yield { type: "provider.updated" };
          if (!signal.aborted)
            await new Promise((resolve) =>
              signal.addEventListener("abort", resolve, { once: true }),
            );
        },
      },
      provider: {
        transform: async (callback) => {
          providers = callback;
        },
        reload: async () => {
          reloaded = true;
          published.resolve();
          await new Promise((resolve) => setImmediate(resolve));
        },
      },
      model: {
        transform: async (callback) => {
          models = callback;

          return {
            dispose: async () => {
              if (models === callback) models = undefined;
            },
          };
        },
      },
    },
    transform(editor, override) {
      assert.ok(reloaded, "publish providers after asynchronous discovery");
      providers(editor);
      override?.(editor);
      models({
        provider: editor,
        get: (providerID, id) => editor.get(providerID)?.models.get(id),
        update: editor.models.update,
      });
    },
  };
}

test("v2 publishes reasoning effort variants for custom-provider model identities", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "catalog.example")
      return Response.json(customProviderCatalog);
    if (url.pathname === "/api/providers")
      return Response.json([
        { id: "self-host", compatibility: { openai_chat: true } },
      ]);
    assert.equal(url.pathname, "/v1/models");
    return Response.json({
      data: customModelAliases.map((id) => ({
        id,
        metadata: { provider: { id: "self-host" } },
      })),
    });
  });
  const { hooks, transform } = createTransforms();
  const cleanup = await plugin.setup({
    rpc: { register: async () => ({ dispose: async () => {} }) },
    options: {
      baseUrl: "https://aperture.example",
      apiKey: "test-key",
      modelsDevUrl: "https://catalog.example",
      disableModelsDev: false,
    },
    ...hooks,
  });
  t.after(cleanup);
  const { editor, records } = createProviders();
  await transform(editor);
  await transform(editor);
  for (const id of customModelAliases) {
    const model = records.get("aperture-self-host").models.get(id);
    assert.equal(model.modelID, `self-host/${id}`);
    assert.equal(model.enabled, true);
    assert.deepEqual(
      model.variants,
      ["low", "high", "max"].map((effort) => ({
        id: effort,
        headers: {},
        body: { reasoning_effort: effort },
      })),
    );
  }
});

test("one package supports v1 server hooks and v2 provider transforms", async (t) => {
  assert.equal(plugin.server, TailscaleAperturePlugin);
  assert.equal(plugin.id, "opencode-plugin-tsaperture");
  const protocols = [
    ["chat", { openai_chat: true }],
    ["responses", { openai_responses: true }],
    ["anthropic", { anthropic_messages: true }],
    ["vertex", { google_generate_content: true }],
    ["vertex-raw", { google_raw_predict: true }],
    ["bedrock", { bedrock_converse: true }],
    ["opencode-go-x-google", { gemini_generate_content: true }],
    ["opencode-go-x-responses", { openai_responses: true }],
  ];
  const metadata = {
    id: "model",
    name: "Catalog Model",
    family: "example",
    release_date: "2026-09-01",
    tool_call: true,
    temperature: false,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 200_000, input: 180_000, output: 20_000 },
    cost: {
      input: 1,
      output: 2,
      cache_read: 0.1,
      cache_write: 0.2,
      context_over_200k: {
        input: 3,
        output: 4,
        cache_read: 0.3,
        cache_write: 0.4,
      },
    },
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  };
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "catalog.example")
      return Response.json(
        Object.fromEntries(
          protocols.map(([id]) => [
            id.split("-x-", 1)[0],
            {
              id: id.split("-x-", 1)[0],
              name: id,
              models: { model: metadata },
            },
          ]),
        ),
      );
    assert.equal(url.hostname, "aperture.example");
    if (url.pathname === "/api/providers")
      return Response.json(
        protocols.map(([id, compatibility]) => ({
          id,
          name: id,
          compatibility,
        })),
      );
    assert.equal(url.pathname, "/v1/models");
    return Response.json({
      data: protocols.map(([id]) => ({
        id: "model",
        object: "model",
        created: 0,
        owned_by: id,
        metadata: { provider: { id, name: id } },
      })),
    });
  });
  const options = {
    baseUrl: "https://aperture.example",
    apiKey: "test-key",
    modelsDevUrl: "https://catalog.example",
    disableModelsDev: false,
  };
  const legacy = await plugin.server(
    {
      directory: "/tmp",
      client: {
        app: { log: async () => ({}) },
        tui: { showToast: async () => ({}) },
      },
    },
    options,
  );
  const config = {};
  await legacy.config(config);
  assert.equal(
    JSON.parse(await legacy.tool.list_aperture_models.execute({})).count,
    protocols.length,
  );

  const { hooks, transform } = createTransforms();
  const cleanup = await plugin.setup({
    rpc: { register: async () => ({ dispose: async () => {} }) },
    options,
    ...hooks,
  });
  t.after(cleanup);
  const { editor: providers, records } = createProviders();
  await transform(providers);
  for (const [id] of protocols) {
    const providerID = `aperture-${id}`;
    const expected = config.provider[providerID];
    const { provider, models } = records.get(providerID);
    assert.equal(
      provider.package,
      id === "vertex-raw"
        ? "@opencode/ai/providers/google-vertex-messages"
        : `aisdk:${expected.npm}`,
      id,
    );
    assert.equal(provider.settings.baseURL, expected.options.baseURL, id);
    if (id === "vertex-raw") {
      assert.equal(provider.settings.accessToken, "test-key");
      assert.equal(provider.settings.apiKey, undefined);
      assert.equal(provider.settings.generateAuthToken, undefined);
      assert.equal(await expected.options.generateAuthToken(), "test-key");
      const pluginURL = import.meta.resolve("@opencode/plugin");
      const aiPackage = pathToFileURL(
        findPackageJSON("@opencode/ai", pluginURL),
      );
      const sdk = await import(
        new URL("./dist/providers/google-vertex-messages.js", aiPackage)
      );
      const { Effect } = await import(
        createRequire(pluginURL).resolve("effect")
      );
      const { compile } = await import(
        new URL("./dist/route/client.js", aiPackage)
      );
      const nativeModel = sdk.model(
        expected.models.model.id,
        provider.settings,
      );
      const request = {
        model: nativeModel,
        system: [],
        tools: [],
        messages: [
          { role: "user", content: [{ type: "text", text: "Hello" }] },
        ],
        maxTokens: 16,
      };
      const { body, prepared } = await Effect.runPromise(compile(request));
      assert.equal(body.anthropic_version, "vertex-2023-10-16");
      assert.equal(body.model, undefined);
      assert.equal(
        prepared.request.url,
        `${provider.settings.baseURL}/vertex-raw/model:streamRawPredict`,
      );
      assert.equal(prepared.request.headers.authorization, "Bearer test-key");
    } else assert.equal(provider.settings.apiKey, "test-key", id);
    assert.equal(provider.activation, "enabled", id);
    if (id === "bedrock") assert.equal(provider.settings.region, "us-east-1");
    const model = models.get("model");
    assert.equal(model.modelID, expected.models.model.id, id);
    if (id === "opencode-go-x-google") {
      assert.equal(expected.npm, "@ai-sdk/google");
      assert.equal(
        provider.settings.baseURL,
        "https://aperture.example/v1beta",
      );
      assert.equal(model.modelID, "model");
    }
    assert.deepEqual(model.limit, expected.models.model.limit, id);
    assert.deepEqual(model.capabilities, {
      tools: true,
      temperature: false,
      input: ["text", "image"],
      output: ["text"],
    });
    assert.equal(model.family, "example");
    assert.equal(model.time.released, Date.parse("2026-09-01"));
    assert.deepEqual(model.cost, [
      { input: 1, output: 2, cache: { read: 0.1, write: 0.2 } },
      {
        tier: { type: "context", size: 200_000 },
        input: 3,
        output: 4,
        cache: { read: 0.3, write: 0.4 },
      },
    ]);
    const bodies = {
      chat: { reasoning_effort: "low" },
      responses: { reasoning: { effort: "low" } },
      anthropic: { output_config: { effort: "low" } },
      "vertex-raw": { output_config: { effort: "low" } },
      vertex: {
        generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
      },
      "opencode-go-x-google": {
        generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
      },
      "opencode-go-x-responses": { reasoning: { effort: "low" } },
    };
    assert.deepEqual(
      model.variants[0],
      bodies[id]
        ? {
            id: "low",
            headers: {},
            body: bodies[id],
          }
        : undefined,
    );
  }
  await transform(providers);
  assert.equal(
    records.get("aperture-chat").models.get("model").variants.length,
    2,
  );

  const { editor: overrides, records: overridden } = createProviders();
  overrides.update("aperture-chat", (provider) => {
    provider.name = "My Aperture";
    provider.package = "aisdk:custom-sdk";
    provider.settings = {
      baseURL: "https://custom.example",
      apiKey: "custom-key",
    };
  });
  overrides.models.update("aperture-chat", "model", (model) => {
    model.name = "My Model";
    model.modelID = "custom/model";
    model.enabled = false;
    model.limit.output = 100;
    model.capabilities.temperature = true;
    model.body = { temperature: 0.2 };
    model.variants = [
      { id: "low", headers: { custom: "value" }, body: { custom: true } },
    ];
  });
  await transform(overrides);
  const custom = overridden.get("aperture-chat").models.get("model");
  assert.equal(overridden.get("aperture-chat").provider.name, "My Aperture");
  assert.equal(
    overridden.get("aperture-chat").provider.settings.apiKey,
    "custom-key",
  );
  assert.equal(
    overridden.get("aperture-chat").provider.package,
    "aisdk:custom-sdk",
  );
  assert.equal(custom.name, "My Model");
  assert.equal(custom.modelID, "custom/model");
  assert.equal(custom.enabled, false);
  assert.equal(custom.capabilities.temperature, true);
  assert.deepEqual(custom.limit, {
    context: 200_000,
    input: 180_000,
    output: 100,
  });
  assert.deepEqual(custom.body, { temperature: 0.2 });
  assert.deepEqual(custom.variants[0].body, { custom: true });
  assert.equal(
    custom.variants.length,
    1,
    "custom SDKs receive no generated variants",
  );

  const perModel = createProviders();
  perModel.editor.models.update("aperture-chat", "model", (model) => {
    model.capabilities = { tools: false, input: [], output: ["audio"] };
  });
  perModel.editor.models.update("aperture-responses", "model", (model) => {
    model.capabilities = { tools: false, input: [], output: [] };
  });
  transform(perModel.editor, (editor) => {
    editor.models.update("aperture-chat", "model", (model) => {
      model.package = "@opencode/ai/providers/anthropic";
    });
    editor.models.update("aperture-responses", "model", (model) => {
      model.package = "aisdk:custom-sdk";
      model.variants = [{ id: "manual", body: { custom: true } }];
    });
  });
  assert.equal(
    perModel.records.get("aperture-responses").models.get("model").capabilities
      .tools,
    false,
  );
  const changed = perModel.records.get("aperture-chat").models.get("model");
  assert.deepEqual(changed.capabilities, {
    tools: false,
    input: ["text", "image"],
    output: ["audio"],
    temperature: false,
  });
  assert.deepEqual(changed.variants[0].body, {
    output_config: { effort: "low" },
  });
  assert.deepEqual(
    perModel.records.get("aperture-responses").models.get("model").variants,
    [{ id: "manual", body: { custom: true } }],
  );

  const { editor: rawOverrides, records: rawRecords } = createProviders();
  rawOverrides.update("aperture-vertex-raw", (provider) => {
    provider.settings = { apiKey: "override-key" };
  });
  await transform(rawOverrides);
  assert.equal(
    rawRecords.get("aperture-vertex-raw").provider.settings.accessToken,
    "override-key",
  );
  assert.equal(
    rawRecords.get("aperture-vertex-raw").provider.settings.apiKey,
    undefined,
  );

  for (const packageName of [
    "aisdk:@ai-sdk/anthropic",
    "@opencode/ai/providers/anthropic",
  ]) {
    const { editor, records: overridden } = createProviders();
    editor.update("aperture-chat", (provider) => {
      provider.package = packageName;
    });
    await transform(editor);
    assert.deepEqual(
      overridden.get("aperture-chat").models.get("model").variants,
      [
        { id: "low", headers: {}, body: { output_config: { effort: "low" } } },
        {
          id: "high",
          headers: {},
          body: { output_config: { effort: "high" } },
        },
      ],
    );
  }
});

test("the v2 terminal reads the startup result, including when it attaches after discovery", async (t) => {
  const { default: terminal } = await import("opencode-plugin-tsaperture/tui");
  t.mock.method(console, "error", () => {});
  let failing = true;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/api/providers")) return Response.json([]);
    return failing
      ? new Response(null, { status: 503 })
      : Response.json({ data: [] });
  });
  for (const shouldFail of [true, false]) {
    failing = shouldFail;
    const toasts = [];
    let registration;
    const registered = new Promise((resolve) => {
      registration = resolve;
    });
    let disposed = false;
    const server = plugin.setup({
      options: { baseUrl: "https://aperture.example", disableModelsDev: true },
      rpc: {
        register: async (definition, handlers) => {
          registration({ definition, handlers });
          return {
            dispose: async () => {
              disposed = true;
            },
          };
        },
      },
      provider: { transform: async () => {}, reload: async () => {} },
    });
    const { definition, handlers } = await registered;
    const location = { directory: "/tmp" };
    const context = {
      location,
      client: {
        rpc(contract) {
          assert.deepEqual(contract, definition);
          return {
            startupError: (input, options) => {
              assert.equal(input, null);
              assert.deepEqual(options, { location });
              return handlers.startupError();
            },
          };
        },
      },
      ui: { toast: { show: (toast) => toasts.push(toast) } },
    };
    await terminal.setup(context);
    const cleanup = await server;
    assert.equal(toasts.length, shouldFail ? 1 : 0);
    if (shouldFail) {
      assert.equal(toasts[0].variant, "error");
      assert.match(toasts[0].message, /Failed to fetch models: 503/);
      await terminal.setup(context);
      assert.deepEqual(toasts[1], toasts[0]);
    }
    await cleanup();
    assert.equal(disposed, true);
  }
});
