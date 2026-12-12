![NPM Version](https://img.shields.io/npm/v/opencode-plugin-tsaperture)

# OpenCode Tailscale Aperture Plugin

Automatically populate models from Tailscale Aperture.

## v0.5.8 release notes

- Updated dependencies and added runtime tests for OpenCode v1.19.6 and v2.5.1.
- Added Models.dev v2 catalog support and improved matching for aliases and conflicting model IDs.
- Fixed discovery recovery after startup failures and preserved custom request headers and per-model SDK overrides.

## v0.5.7 release notes

- Pass the bare model ID to the Gemini SDK so streaming requests work through Aperture. OpenCode still lists the model under its discovered provider.

## v0.5.6 release notes

- Added a `models/` prefix to provider-qualified Gemini request paths.

## v0.5.5 release notes

- Startup model discovery failures now appear as error toasts in both OpenCode terminals.
- Model refreshes publish provider metadata and models together, skip malformed entries, and resolve ambiguous lookups by route.
- Inferred pricing and retirement status stay local to their provider.

## v0.5.4 release notes

- Updated dependencies, including `@opencode-ai/plugin` 1.19.5 and `@opencode/plugin` 2.2.6, and refreshed the Biome schema.
- Applied `pnpm audit --fix` overrides for `glob`, `minimatch`, `toml`, and `zod` to resolve dependency security advisories.

## v0.5.3 release notes

- Conflicting canonical model identities now remain unmatched even when one catalog entry belongs to the publisher, preventing incorrect capability and limit defaults.

## v0.5.2 release notes

- Custom Aperture providers can resolve Models.dev capabilities and reasoning efforts by model name and canonical identity, including case differences and publisher-prefixed model IDs.
- A discovered model such as `deepseek/deepseek-v4.1-flash-1017` can match the catalog while retaining its Aperture provider route, such as `vllm/deepseek/deepseek-v4.1-flash-1017`.
- Inferred publisher profiles omit publisher pricing and retirement status. Provider-specific matches and explicit model settings retain precedence.
- Added custom-provider matching and reasoning-variant coverage for OpenCode v1 and v2.

## v0.5.1 release notes

- Updated dependencies, including `@opencode-ai/plugin` 1.19.4 and `@opencode/plugin` 2.2.0.
- V2 now preserves the catalog's temperature-support capability and explicit overrides.
- Runtime checks load the package root through its exports, and CI now tests OpenCode CLI 2.2.0.

## v0.5.0 release notes

- Providers are now registered in OpenCode by ID rather than display name. You may need to favorite some models again after upgrading.
- Explicitly empty API keys now clear inherited credentials.
- Vertex generate-content and Anthropic raw-predict routes use separate adapters; raw-predict authentication uses the Aperture key without loading Google credentials.
- V2 reasoning variants follow the effective SDK, including configured overrides.
- Invalid Models.dev catalog entries are skipped with warnings while valid entries remain available.
- Updated dependencies, including `@opencode-ai/plugin` 1.19.0 and `@opencode/plugin` 2.0.29.

## OpenCode compatibility

The plugin targets the latest stable OpenCode v1 and v2 releases, currently
`opencode-ai` 1.19.6 and `@opencode/cli` 2.5.1. Install either CLI. The default
export provides the v1 `server` and v2 `setup` entry points. Direct v1 callers
can also import the named `TailscaleAperturePlugin` function.

Local development and CI use the same two CLI versions from `pnpm-lock.yaml`.
`pnpm test` checks plugin loading and model publication against a local mock
Aperture endpoint, including package root resolution and per-model SDK
overrides in v2. Set `OPENCODE_V2_BIN` to test an alternate v2 binary.
These checks do not exercise upstream inference.

Both entry points share model discovery, provider grouping, protocol selection,
and Models.dev enrichment. V2 registers replayable provider transforms and maps
limits, modalities, costs, release dates, and reasoning variants to its model
schema, including the temperature-support capability. Existing catalog settings
take precedence over discovery defaults.
V2 publishes effort variants after OpenCode applies provider and model
configuration. Each variant uses the selected model's SDK wire format.
Bedrock and custom SDKs retain their configured variants without generated ones.

Both versions show an error toast in the terminal UI if startup model discovery fails.
OpenCode v2 also writes diagnostics to stderr. The two model lookup tools are v1-only.
OpenCode v2 supplies project, session, and client headers to model requests.
V2's model schema also has no
equivalent for v1's reasoning, attachment, or interleaved flags;
input modalities still describe supported attachments.

## Configuration

Configure the Aperture base URL using one of these methods (in order of precedence):

### 1. Plugin Options (opencode.json)

OpenCode v1:

```json
{
  "plugin": [
    ["opencode-plugin-tsaperture", { "baseUrl": "http://ai.my-tailnet.ts.net" }]
  ]
}
```

OpenCode v2:

```json
{
  "plugins": [
    {
      "package": "opencode-plugin-tsaperture",
      "options": { "baseUrl": "http://ai.my-tailnet.ts.net" }
    }
  ]
}
```

### 2. Environment Variable

```bash
export APERTURE_BASE_URL="http://ai.my-tailnet.ts.net"
```

### 3. Config File (aperture.json)

Create `aperture.json` in the opencode config directory:

**macOS:**
```bash
~/Library/Application\ Support/opencode/aperture.json
```

**Linux:**
```bash
~/.config/opencode/aperture.json
```

**Windows:**
```
%APPDATA%\opencode\aperture.json
```

Contents:
```json
{
  "baseUrl": "http://ai.my-tailnet.ts.net",
  "apiKey": ""
}
```

`apiKey` is optional. Set it when your Aperture endpoint requires bearer auth.
An explicitly empty plugin option or `APERTURE_API_KEY` clears inherited credentials.
SDKs that require a key receive a harmless placeholder when authentication is disabled.

### API compatibility

The plugin reads Aperture provider compatibility metadata and registers each provider with the matching OpenCode provider package and endpoint. It supports OpenAI Responses and Chat Completions, Anthropic Messages, Google Vertex, Amazon Bedrock, and Gemini Generate Content routes.

Vertex generate-content and Anthropic raw-predict routes use separate adapters.
Raw-predict authentication uses the Aperture key, without loading Google credentials.

Provider keys use `aperture-` followed by the URL-encoded Aperture route ID;
display names are labels only. This keeps routes distinct when names coincide.
You may need to favorite some models again after upgrading.

### Models.dev enrichment

The plugin enriches Aperture's `/v1/models` response with legacy or v2 Models.dev catalogs. Matching entries supply limits, modalities, capabilities, reasoning efforts, family, release date and token prices. OpenCode v2 supports multiple context pricing tiers. OpenCode v1 can represent only the 200,000-token tier.

Provider-specific matches take precedence. Provider IDs with an `-x-` suffix use the base ID for Models.dev lookup, so `opencode-go-x-anthropic` and `opencode-go-x-responses` both use the `opencode-go` catalog entry while retaining their separate API compatibility and SDK configuration. An `opencode-go-x-google` provider advertising `gemini_generate_content` uses the same catalog entry and routes through `@ai-sdk/google` at `/v1beta/models/<model>:streamGenerateContent`.

Custom providers can also match by model name, including case differences and publisher-prefixed IDs. For example, `vllm/deepseek/deepseek-v4.1-flash-1017` keeps its vLLM route while resolving `deepseek/deepseek-v4.1-flash-1017` through the catalog. When several hosts list the model, the plugin uses `canonical_model_id` to find the publisher's model profile and reasoning efforts, preferring an active publisher alias. It does not copy that publisher's pricing or retirement status into the inferred model. Conflicting model identities remain unmatched, and explicit model settings still override inferred defaults. These capabilities describe the catalog model; the self-hosted server must support the advertised inputs and effort parameters.

Optional `aperture.json` fields:

```json
{
  "modelsDevUrl": "https://models.dev",
  "modelsDevPath": "/path/to/models-dev-api.json",
  "disableModelsDev": false
}
```

The plugin accepts a catalog base URL or a full JSON URL such as
`https://models.dev/experimental/v2.0/api.json?type=chat`. The default remains
`https://models.dev/api.json`. A local file takes precedence over HTTP.
OpenCode's `OPENCODE_MODELS_URL` and `OPENCODE_MODELS_PATH` are also supported.
`OPENCODE_DISABLE_MODELS_FETCH=1` or `true` disables HTTP fetching while leaving
local files available. Values `0` and `false` allow fetching. Set
`disableModelsDev` to `true` to disable both sources.

## Usage

Once configured, Aperture models appear in the model picker. On v1, the
assistant can also call these plugin tools:

- `list_aperture_models` - List available models from Aperture
- `get_aperture_model` with `modelId` - Get model details by provider-qualified route ID or unique model ID. Ambiguous IDs return the candidate routes.
