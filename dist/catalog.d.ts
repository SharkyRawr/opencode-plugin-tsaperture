export declare function parseCatalogModel(value: unknown): {
    id: string;
    name: string;
    canonical_model_id?: string | undefined;
    family?: string | undefined;
    release_date?: string | undefined;
    attachment?: boolean | undefined;
    status?: "active" | "alpha" | "beta" | "deprecated" | undefined;
    cost?: {
        input: number;
        output: number;
        cache_read?: number | undefined;
        cache_write?: number | undefined;
        context_over_200k?: {
            input: number;
            output: number;
            cache_read?: number | undefined;
            cache_write?: number | undefined;
        } | undefined;
        tiers?: {
            input: number;
            output: number;
            cache_read?: number | undefined;
            cache_write?: number | undefined;
            tier: {
                type: "context";
                size: number;
            };
        }[] | undefined;
    } | undefined;
    limit?: {
        context: number;
        input?: number | undefined;
        output: number;
    } | undefined;
    reasoning?: boolean | undefined;
    temperature?: boolean | undefined;
    tool_call?: boolean | undefined;
    modalities?: {
        input: ("audio" | "image" | "pdf" | "text" | "video")[];
        output: ("audio" | "image" | "pdf" | "text" | "video")[];
    } | undefined;
    interleaved?: true | {
        field: "reasoning_content" | "reasoning_details";
    } | undefined;
    reasoning_options?: {
        type: string;
        values?: (string | null)[] | undefined;
    }[] | undefined;
} | undefined;
//# sourceMappingURL=catalog.d.ts.map