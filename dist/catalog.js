import { tool } from "@opencode-ai/plugin";
const catalogNumber = tool.schema.number().finite().nonnegative();
const catalogCost = tool.schema.object({
    input: catalogNumber,
    output: catalogNumber,
    cache_read: catalogNumber.optional(),
    cache_write: catalogNumber.optional(),
});
const catalogModalities = tool.schema.array(tool.schema.enum(["text", "audio", "image", "video", "pdf"]));
const legacyModel = tool.schema.object({
    id: tool.schema.string(),
    name: tool.schema.string(),
    canonical_model_id: tool.schema.string().optional(),
    family: tool.schema.string().optional(),
    release_date: tool.schema.string().optional(),
    attachment: tool.schema.boolean().optional(),
    status: tool.schema
        .enum(["active", "alpha", "beta", "deprecated"])
        .optional(),
    cost: catalogCost
        .extend({
        context_over_200k: catalogCost.optional(),
        tiers: tool.schema
            .array(catalogCost.extend({
            tier: tool.schema.object({
                type: tool.schema.literal("context"),
                size: catalogNumber.int(),
            }),
        }))
            .optional(),
    })
        .optional(),
    limit: tool.schema
        .object({
        context: catalogNumber,
        input: catalogNumber.optional(),
        output: catalogNumber,
    })
        .optional(),
    reasoning: tool.schema.boolean().optional(),
    temperature: tool.schema.boolean().optional(),
    tool_call: tool.schema.boolean().optional(),
    modalities: tool.schema
        .object({
        input: catalogModalities,
        output: catalogModalities,
    })
        .optional(),
    interleaved: tool.schema
        .union([
        tool.schema.literal(true),
        tool.schema.object({
            field: tool.schema.enum(["reasoning_content", "reasoning_details"]),
        }),
    ])
        .optional(),
    reasoning_options: tool.schema
        .array(tool.schema.object({
        type: tool.schema.string(),
        values: tool.schema.array(tool.schema.string().nullable()).optional(),
    }))
        .optional(),
});
const z = tool.schema;
const writePrice = z
    .union([catalogNumber, z.record(z.string(), catalogNumber)])
    .transform((value) => typeof value === "number" ? value : Object.values(value)[0]);
const cache = z.object({
    read: catalogNumber.optional(),
    write: writePrice.optional(),
    explicit: z
        .object({ read: catalogNumber.optional(), write: writePrice.optional() })
        .optional(),
});
const price = z.object({
    unit: z.string().optional(),
    price: catalogNumber,
    cache: cache.optional(),
    overrides: z
        .array(z.object({
        when: z.record(z.string(), z.unknown()),
        price: catalogNumber.optional(),
        cache: cache.optional(),
    }))
        .optional(),
});
const textCost = z
    .object({
    input: price.optional(),
    output: price.optional(),
})
    .transform(({ input, output }) => {
    if (!input ||
        !output ||
        [input, output].some((item) => item.unit && item.unit !== "token"))
        return undefined;
    const base = {
        input: input.price,
        output: output.price,
        cache_read: input.cache?.read ?? input.cache?.explicit?.read,
        cache_write: input.cache?.write ?? input.cache?.explicit?.write,
    };
    const tiers = new Map();
    for (const [direction, source] of [
        ["input", input],
        ["output", output],
    ]) {
        for (const { when, price, cache } of source.overrides ?? []) {
            if (Object.keys(when).length !== 1)
                continue;
            const threshold = contextThreshold.safeParse(when.context);
            if (!threshold.success)
                continue;
            const size = threshold.data.gt ?? threshold.data.gte;
            if (size === undefined)
                continue;
            const tier = tiers.get(size) ?? { ...base };
            tier[direction] = price ?? tier[direction];
            tier.cache_read =
                cache?.read ?? cache?.explicit?.read ?? tier.cache_read;
            tier.cache_write =
                cache?.write ?? cache?.explicit?.write ?? tier.cache_write;
            tiers.set(size, tier);
        }
    }
    return {
        ...base,
        tiers: [...tiers]
            .sort(([a], [b]) => a - b)
            .map(([size, prices]) => ({
            tier: { type: "context", size },
            ...prices,
        })),
    };
});
const contextThreshold = z.strictObject({
    gt: catalogNumber.int().optional(),
    gte: catalogNumber.int().optional(),
});
const modalities = z
    .array(z.string())
    .transform((values) => {
    const kinds = values.map((value) => value === "application/pdf" ? "pdf" : value.split("/", 1)[0]);
    return [...new Set(kinds)].filter((kind) => ["text", "audio", "video", "image", "pdf"].includes(kind));
})
    .pipe(catalogModalities);
// Convert the v2 catalog at the boundary. Routing still comes from Aperture.
const v2Model = legacyModel
    .pick({
    id: true,
    name: true,
    family: true,
    release_date: true,
    canonical_model_id: true,
    status: true,
})
    .extend({
    canonical_id: z.string().optional(),
    capabilities: z.object({
        tools: z.object({ supported: z.boolean() }).optional(),
        temperature: z.boolean().optional(),
        reasoning: z
            .object({
            supported: z.boolean(),
            effort: z.array(z.string()).optional(),
        })
            .optional(),
    }),
    modalities: z.object({ input: modalities, output: modalities }).optional(),
    limit: z
        .object({
        context: catalogNumber.int().optional(),
        input: catalogNumber.int().optional(),
        output: catalogNumber.int().optional(),
    })
        .optional(),
    cost: z.object({ text: textCost.optional() }).optional(),
    api: z
        .object({
        "chat-completions": z
            .object({
            compatibility: z
                .object({ reasoning_field: z.string().optional() })
                .optional(),
        })
            .optional(),
    })
        .optional(),
})
    .transform(({ canonical_id, capabilities, cost, api, limit, ...model }) => {
    const effort = capabilities.reasoning?.effort;
    const field = api?.["chat-completions"]?.compatibility?.reasoning_field;
    return {
        ...model,
        canonical_model_id: canonical_id ?? model.canonical_model_id,
        limit: limit && {
            context: limit.context ?? limit.input ?? 128_000,
            input: limit.input,
            output: limit.output ?? 8_192,
        },
        cost: cost?.text,
        attachment: model.modalities?.input.some((value) => value !== "text"),
        tool_call: capabilities.tools?.supported,
        temperature: capabilities.temperature,
        reasoning: capabilities.reasoning?.supported,
        reasoning_options: capabilities.reasoning?.supported && effort
            ? [{ type: "effort", values: effort }]
            : undefined,
        interleaved: field === "reasoning_content" || field === "reasoning_details"
            ? { field }
            : undefined,
    };
});
export function parseCatalogModel(value) {
    const schema = value && typeof value === "object" && "capabilities" in value
        ? v2Model
        : legacyModel;
    return schema.safeParse(value).data;
}
//# sourceMappingURL=catalog.js.map