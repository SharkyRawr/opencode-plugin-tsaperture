import assert from "node:assert/strict";
import test from "node:test";
import { TailscaleAperturePlugin } from "../dist/index.js";

import { mockModelsResponse } from "./mock-data.mjs";
import {
  customModelAliases,
  customProviderCatalog,
} from "./model-identity-fixture.mjs";

test("custom providers resolve model names and canonical identities without inheriting host pricing or retirement", async (t) => {
  let providerID = "self-host";
  let catalog = customProviderCatalog;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "catalog.example") return Response.json(catalog);
    if (url.pathname === "/api/providers")
      return Response.json([
        { id: providerID, compatibility: { openai_chat: true } },
      ]);
    assert.equal(url.pathname, "/v1/models");
    return Response.json({
      data: customModelAliases.map((id) => ({
        id,
        metadata: { provider: { id: providerID } },
      })),
    });
  });
  async function discover(existing = {}) {
    const hooks = await TailscaleAperturePlugin(
      {
        directory: "/tmp",
        client: {
          app: { log: async () => ({}) },
          tui: { showToast: async () => ({}) },
        },
      },
      {
        baseUrl: "https://aperture.example",
        apiKey: "test-key",
        modelsDevUrl: "https://catalog.example",
        disableModelsDev: false,
      },
    );
    await hooks.config(existing);
    return existing.provider[`aperture-${providerID}`].models;
  }

  for (const entries of [
    Object.entries(catalog),
    Object.entries(catalog).reverse(),
  ]) {
    catalog = Object.fromEntries(entries);
    const models = await discover();
    for (const id of customModelAliases) {
      const model = models[id];
      assert.equal(model.id, `self-host/${id}`);
      assert.equal(model.reasoning, true, id);
      assert.equal(model.cost, undefined, id);
      assert.equal(model.status, undefined, id);
      assert.deepEqual(model.modalities.input, ["text", "image"], id);
      assert.deepEqual(
        model.variants,
        {
          low: { reasoningEffort: "low" },
          high: { reasoningEffort: "high" },
          max: { reasoningEffort: "max" },
        },
        id,
      );
    }
  }

  const id = customModelAliases[0];
  const overridden = await discover({
    provider: {
      "aperture-self-host": {
        models: { [id]: { reasoning: false, cost: { input: 0, output: 0 } } },
      },
    },
  });
  assert.equal(overridden[id].reasoning, false);
  assert.deepEqual(overridden[id].cost, { input: 0, output: 0 });

  providerID = "host-a";
  const hosted = await discover();
  assert.equal(hosted[id].status, "beta");
  assert.deepEqual(hosted[id].cost, { input: 10, output: 20 });
  assert.deepEqual(hosted[id].variants, {
    high: { reasoningEffort: "high" },
    extreme: { reasoningEffort: "extreme" },
  });

  providerID = "self-host";
  catalog = structuredClone(customProviderCatalog);
  catalog.publisher.models = {
    "model-v1": {
      ...catalog.publisher.models.current,
      id: "model-v1",
      canonical_model_id: undefined,
    },
  };
  const firstParty = await discover();
  assert.equal(firstParty[id].reasoning, true);
  assert.deepEqual(Object.keys(firstParty[id].variants), [
    "low",
    "high",
    "max",
  ]);

  catalog = structuredClone(customProviderCatalog);
  catalog["host-b"].models["weights-org/model-v1"] = {
    id: "weights-org/model-v1",
    name: "V2 host alias",
    canonical_id: "other/model-v1",
    capabilities: { reasoning: { supported: true } },
  };
  assert.equal(
    (await discover())[id].reasoning,
    false,
    "v2 canonical ID conflicts",
  );

  catalog = structuredClone(customProviderCatalog);
  catalog["host-b"].models["weights-org/model-v1"].canonical_model_id =
    "other/model-v1";
  const ambiguous = await discover();
  assert.equal(ambiguous[id].reasoning, false);
  assert.equal(ambiguous[id].variants, undefined);

  catalog.publisher.models[id] = { ...catalog.publisher.models.current, id };
  const ambiguousFirstParty = await discover();
  assert.equal(ambiguousFirstParty[id].reasoning, false);
  assert.equal(ambiguousFirstParty[id].variants, undefined);

  catalog = structuredClone(customProviderCatalog);
  catalog.publisher.models.model.limit = { context: 1234, output: 1000 };
  const active = await discover();
  for (const key of ["model", "publisher/model"])
    assert.equal(active[key].limit.context, 64000, "prefer the active alias");

  catalog["host-a"].models["publisher/model"].canonical_model_id =
    "other/model";
  const conflict = await discover();
  assert.equal(conflict["publisher/model"].reasoning, false);
  assert.equal(conflict["publisher/model"].variants, undefined);
  providerID = "host-a";
  const direct = await discover();
  assert.equal(direct["publisher/model"].status, "beta");
});

test("a unique cross-provider match supplies capabilities without host pricing or retirement", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "models.dev" && url.pathname === "/api.json") {
      return Response.json({
        moonshot: {
          id: "moonshot",
          name: "Moonshot",
          models: {
            "kimi-k3": {
              id: "kimi-k3",
              name: "Kimi K3",
              limit: { context: 128000, output: 8192 },
              cost: { input: 3.0, output: 15.0 },
              status: "deprecated",
              temperature: true,
              tool_call: true,
              reasoning: false,
            },
          },
        },
      });
    }

    if (url.hostname === "aperture.example") {
      if (url.pathname === "/api/providers") {
        return Response.json([
          {
            id: "opencode-go",
            name: "OpenCode Go",
            compatibility: { openai_chat: true },
          },
        ]);
      }
      if (url.pathname === "/v1/models") {
        return Response.json(mockModelsResponse);
      }
    }

    assert.fail(`unexpected fetch: ${url.toString()}`);
  };

  try {
    const plugin = await TailscaleAperturePlugin(
      {
        directory: "/tmp",
        client: {
          app: { log: async () => ({}) },
          tui: { showToast: async () => ({}) },
        },
      },
      {
        baseUrl: "https://aperture.example",
        modelsDevUrl: "https://models.dev",
        disableModelsDev: false, // Ensure it's enabled
      },
    );

    const config = {};
    await plugin.config(config);

    const providerModel =
      config.provider["aperture-opencode-go"].models["kimi-k3"];

    // The defaults from Models.dev catalog are merged with Aperture models.
    assert.equal(providerModel.limit.context, 128000);
    assert.equal(providerModel.limit.output, 8192);
    assert.equal(providerModel.temperature, true);
    assert.equal(providerModel.tool_call, true);
    assert.equal(providerModel.cost, undefined);
    assert.equal(providerModel.status, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("maps models.dev reasoning_options effort values to variants", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "models.dev" && url.pathname === "/api.json") {
      return Response.json({
        "test-provider": {
          id: "test-provider",
          name: "Test Provider",
          models: {
            "reasoning-model": {
              id: "reasoning-model",
              name: "Reasoning Model",
              reasoning: true,
              reasoning_options: [
                { type: "effort", values: [" low ", "high", "", "  "] },
                { type: "toggle" },
                { type: "budget_tokens", min: -1, max: 32768 },
              ],
            },
          },
        },
      });
    }

    if (url.hostname === "aperture.example") {
      if (url.pathname === "/api/providers") {
        return Response.json([
          {
            id: "test-provider",
            name: "Test Provider",
            compatibility: { openai_chat: true },
          },
        ]);
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "reasoning-model",
              object: "model",
              created: 0,
              owned_by: "test-provider",
              metadata: {
                provider: { id: "test-provider", name: "Test Provider" },
              },
            },
          ],
        });
      }
    }

    assert.fail(`unexpected fetch: ${url.toString()}`);
  };

  try {
    const plugin = await TailscaleAperturePlugin(
      {
        directory: "/tmp",
        client: {
          app: { log: async () => ({}) },
          tui: { showToast: async () => ({}) },
        },
      },
      {
        baseUrl: "https://aperture.example",
        modelsDevUrl: "https://models.dev",
      },
    );

    const config = {};
    await plugin.config(config);

    const model =
      config.provider["aperture-test-provider"].models["reasoning-model"];
    assert.equal(model.reasoning, true);
    // Values are trimmed, blank/whitespace-only values dropped; non-effort
    // option types ignored.
    assert.deepEqual(model.variants, {
      low: { reasoningEffort: "low" },
      high: { reasoningEffort: "high" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses the base provider for -x- Aperture variants", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "models.dev" && url.pathname === "/api.json") {
      return Response.json({
        "opencode-go": {
          id: "opencode-go",
          name: "OpenCode Go",
          models: {
            "minimax-m2.7": {
              id: "minimax-m2.7",
              name: "MiniMax M2.7",
              limit: { context: 128000, output: 8192 },
              reasoning: true,
            },
          },
        },
      });
    }

    if (url.hostname === "aperture.example") {
      if (url.pathname === "/api/providers") {
        return Response.json([
          {
            id: "opencode-go-x-anthropic",
            name: "OpenCode Go Anthropic API",
            compatibility: { anthropic_messages: true },
          },
          {
            id: "opencode-go-x-responses",
            name: "OpenCode Go Responses API",
            compatibility: { openai_responses: true },
          },
        ]);
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "minimax-m2.7",
              object: "model",
              created: 0,
              owned_by: "opencode-go-x-anthropic",
              metadata: {
                provider: {
                  id: "opencode-go-x-anthropic",
                  name: "OpenCode Go Anthropic API",
                },
              },
            },
            {
              id: "minimax-m2.7",
              object: "model",
              created: 0,
              owned_by: "opencode-go-x-responses",
              metadata: {
                provider: {
                  id: "opencode-go-x-responses",
                  name: "OpenCode Go Responses API",
                },
              },
            },
          ],
        });
      }
    }

    assert.fail(`unexpected fetch: ${url.toString()}`);
  };

  try {
    const plugin = await TailscaleAperturePlugin(
      {
        directory: "/tmp",
        client: {
          app: { log: async () => ({}) },
          tui: { showToast: async () => ({}) },
        },
      },
      {
        baseUrl: "https://aperture.example",
        modelsDevUrl: "https://models.dev",
      },
    );

    const config = {};
    await plugin.config(config);

    assert.equal(
      config.provider["aperture-opencode-go-x-anthropic"].npm,
      "@ai-sdk/anthropic",
    );
    assert.equal(
      config.provider["aperture-opencode-go-x-anthropic"].models["minimax-m2.7"]
        .limit.context,
      128000,
    );
    assert.equal(
      config.provider["aperture-opencode-go-x-responses"].npm,
      "@ai-sdk/openai",
    );
    assert.equal(
      config.provider["aperture-opencode-go-x-responses"].models["minimax-m2.7"]
        .reasoning,
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ignores routing tags when matching Models.dev providers and models", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "models.dev" && url.pathname === "/api.json") {
      return Response.json({
        openrouter: {
          id: "openrouter",
          name: "OpenRouter",
          models: {
            "openai/gpt-5.6-luna": {
              id: "openai/gpt-5.6-luna",
              name: "GPT-5.6 Luna",
              limit: { context: 256000, output: 32768 },
              reasoning: true,
            },
          },
        },
      });
    }

    if (url.hostname === "aperture.example") {
      if (url.pathname === "/api/providers") {
        return Response.json([
          {
            id: "openrouter:floor",
            name: "OpenRouter Floor",
            compatibility: { openai_chat: true },
          },
        ]);
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "openai/gpt-5.6-luna:floor",
              object: "model",
              created: 0,
              owned_by: "openrouter:floor",
              metadata: {
                provider: { id: "openrouter:floor", name: "OpenRouter Floor" },
              },
            },
          ],
        });
      }
    }

    assert.fail(`unexpected fetch: ${url.toString()}`);
  };

  try {
    const plugin = await TailscaleAperturePlugin(
      {
        directory: "/tmp",
        client: {
          app: { log: async () => ({}) },
          tui: { showToast: async () => ({}) },
        },
      },
      {
        baseUrl: "https://aperture.example",
        modelsDevUrl: "https://models.dev",
      },
    );

    const config = {};
    await plugin.config(config);

    const model =
      config.provider["aperture-openrouter%3Afloor"].models[
        "openai/gpt-5.6-luna:floor"
      ];
    assert.equal(model.limit.context, 256000);
    assert.equal(model.limit.output, 32768);
    assert.equal(model.reasoning, true);
    assert.equal(model.id, "openrouter:floor/openai/gpt-5.6-luna:floor");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
