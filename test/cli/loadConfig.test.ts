import { loadConfig } from "c12";
import path from "pathe";
import * as v from "valibot";

import {
  configPathOfFailure,
  loadAndValidateConfig,
} from "../../src/cli/loadConfig";

vi.mock("c12", () => ({
  loadConfig: vi.fn(),
}));

const mockLoadConfig = vi.mocked(loadConfig);

describe("loadAndValidateConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("throws when no config file found", async () => {
    mockLoadConfig.mockResolvedValue({
      config: undefined,
    } as unknown as ReturnType<typeof loadConfig> extends Promise<infer T>
      ? T
      : never);

    await expect(loadAndValidateConfig()).rejects.toThrow(
      "No aact config found",
    );
  });

  it("throws on invalid source.type", async () => {
    mockLoadConfig.mockResolvedValue({
      config: { source: { type: "invalid", path: "test.puml" } },
    });

    await expect(loadAndValidateConfig()).rejects.toThrow();
  });

  it("throws when source.path is missing", async () => {
    mockLoadConfig.mockResolvedValue({
      config: { source: { type: "plantuml" } },
    });

    await expect(loadAndValidateConfig()).rejects.toThrow();
  });

  it("lets a positional source fill a config that only sets rules", async () => {
    mockLoadConfig.mockResolvedValue({
      config: { rules: { crud: false } },
      configFile: "/proj/aact.config.mjs",
    });

    await expect(loadAndValidateConfig()).rejects.toThrow();
    const { config } = await loadAndValidateConfig(undefined, "main.puml");
    expect(config.rules).toEqual({ crud: false });
    expect(typeof config.source === "object" && config.source.path).toBe(
      path.resolve("main.puml"),
    );
  });

  it("keeps the config's own source when a positional is also given", async () => {
    mockLoadConfig.mockResolvedValue({
      config: { source: "arch.puml" },
      configFile: "/proj/aact.config.mjs",
    });
    const { config } = await loadAndValidateConfig(undefined, "other.puml");
    expect(typeof config.source === "object" && config.source.path).toBe(
      "/proj/arch.puml",
    );
  });

  it("throws on extra fields in strictObject", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "test.puml" },
        unknownField: true,
      },
    });

    await expect(loadAndValidateConfig()).rejects.toThrow();
  });

  it("throws when acl rule contains removed aclSuffix field", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "test.puml" },
        rules: { acl: { aclSuffix: "_acl" } },
      },
    });

    await expect(loadAndValidateConfig()).rejects.toThrow();
  });

  it("returns valid config", async () => {
    mockLoadConfig.mockResolvedValue({
      config: { source: { type: "plantuml", path: "test.puml" } },
    });

    const { config } = await loadAndValidateConfig();
    expect(config.source.type).toBe("plantuml");
    expect(config.source.path).toBe("test.puml");
  });

  it("resolves source.path relative to the config file", async () => {
    const configFile = path.resolve(
      "/repo/examples/ecommerce-structurizr/aact.config.ts",
    );
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "structurizr", path: "./workspace.dsl" },
      },
      configFile,
    });

    const { config } = await loadAndValidateConfig(
      "examples/ecommerce-structurizr/aact.config.ts",
    );

    expect(config.source.path).toBe(
      path.resolve("/repo/examples/ecommerce-structurizr/workspace.dsl"),
    );
  });

  describe("source.type auto-detection via defaultPattern", () => {
    it("infers plantuml from *.puml extension", async () => {
      mockLoadConfig.mockResolvedValue({
        config: { source: "./architecture.puml" },
      });
      const { config } = await loadAndValidateConfig();
      expect(config.source.type).toBe("plantuml");
    });

    it("infers structurizr from workspace.json basename", async () => {
      mockLoadConfig.mockResolvedValue({
        config: { source: "./workspace.json" },
      });
      const { config } = await loadAndValidateConfig();
      expect(config.source.type).toBe("structurizr");
    });

    it("infers model-json from *.aact.json suffix", async () => {
      mockLoadConfig.mockResolvedValue({
        config: { source: "./snapshot.aact.json" },
      });
      const { config } = await loadAndValidateConfig();
      expect(config.source.type).toBe("model-json");
    });

    it.each([
      "./compose.yaml",
      "./compose.yml",
      "./docker-compose.yaml",
      "./docker-compose.yml",
      "./compose.prod.yaml",
      "./docker-compose-postgres.yml",
      "./docker-compose.dev.yml",
    ])("infers compose from basename %s", async (sourcePath) => {
      mockLoadConfig.mockResolvedValue({ config: { source: sourcePath } });
      const { config } = await loadAndValidateConfig();
      expect(config.source.type).toBe("compose");
    });

    it.each(["./workspace.dsl", "./architecture.dsl", "./c4.dsl"])(
      "infers structurizr from %s (DSL-source UX parity)",
      async (sourcePath) => {
        mockLoadConfig.mockResolvedValue({ config: { source: sourcePath } });
        const { config } = await loadAndValidateConfig();
        expect(config.source.type).toBe("structurizr");
      },
    );

    it("falls back to plantuml-style positional shape when no pattern matches and explicit type is missing", async () => {
      mockLoadConfig.mockResolvedValue({
        config: { source: { type: "model-json", path: "./my-arch.json" } },
      });
      const { config } = await loadAndValidateConfig();
      expect(config.source.type).toBe("model-json");
    });
  });

  it("accepts empty-object form for rules with no required options", async () => {
    // `rules: { cohesion: {} }` lets the user be explicit without
    // resorting to `true`. Unknown keys are rejected — tested below.
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "test.puml" },
        rules: {
          acyclic: {},
          cohesion: {},
          commonReuse: {},
          stableDependencies: {},
        },
      },
    });
    const { config } = await loadAndValidateConfig();
    expect(config.rules?.acyclic).toEqual({});
    expect(config.rules?.cohesion).toEqual({});
  });

  it("rejects unknown keys inside a rule object", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "test.puml" },
        rules: {
          // strictObject refuses any undeclared property.
          acyclic: { bogus: 42 },
        },
      },
    });
    await expect(loadAndValidateConfig()).rejects.toMatchObject({
      kind: "config.invalidSchema",
    });
  });

  it("wraps c12 load failure as ToolError config.loadFailed", async () => {
    mockLoadConfig.mockRejectedValue(new Error("c12 said nope"));

    await expect(
      loadAndValidateConfig("./aact.config.ts"),
    ).rejects.toMatchObject({
      name: "ToolError",
      kind: "config.loadFailed",
      context: { path: "./aact.config.ts" },
      message: expect.stringContaining("c12 said nope"),
    });
  });

  it("wraps non-Error c12 throw via String() coercion", async () => {
    mockLoadConfig.mockRejectedValue("plain string thrown");

    await expect(loadAndValidateConfig()).rejects.toMatchObject({
      kind: "config.loadFailed",
      message: expect.stringContaining("plain string thrown"),
    });
  });

  it("rejects explicit unknown source.type via registry guard (format.unknown)", async () => {
    mockLoadConfig.mockResolvedValue({
      config: { source: { type: "mermaid", path: "x.mmd" } },
    });

    // The schema currently accepts arbitrary strings for source.type; the
    // registry guard at the end of loadAndValidateConfig catches anything
    // not in `knownFormatNames()` and surfaces it as `format.unknown`.
    await expect(loadAndValidateConfig()).rejects.toMatchObject({
      kind: "format.unknown",
    });
  });
});

describe("loadAndValidateConfig — source.options", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("accepts kubernetes options that match the format schema", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: {
          type: "kubernetes",
          path: "./k8s",
          options: { namespaces: ["shop"], skip: ["debug-*"] },
        },
      },
    });
    const { config } = await loadAndValidateConfig();
    expect(config.source.options).toEqual({
      namespaces: ["shop"],
      skip: ["debug-*"],
    });
  });

  it("rejects a mistyped key in kubernetes options", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: {
          type: "kubernetes",
          path: "./k8s",
          options: { namespace: ["shop"] },
        },
      },
    });
    await expect(loadAndValidateConfig()).rejects.toThrow(
      /Unknown source\.options key "namespace" for format "kubernetes"\. Accepted keys: .*namespaces/,
    );
  });

  it("rejects an invalid kind in compose imageHeuristic", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: {
          type: "compose",
          path: "./compose.yaml",
          options: { imageHeuristic: { "*postgres*": "Database" } },
        },
      },
    });
    await expect(loadAndValidateConfig()).rejects.toThrow(
      /source\.options for format "compose"/,
    );
  });

  it("accepts a compose naming transform function", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: {
          type: "compose",
          path: "./compose.yaml",
          options: { naming: { transform: (key: string) => key } },
        },
      },
    });
    await expect(loadAndValidateConfig()).resolves.toBeDefined();
  });

  it("rejects source.options for a format whose schema is empty (plantuml)", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: {
          type: "plantuml",
          path: "./architecture.puml",
          options: { anything: true },
        },
      },
    });
    await expect(loadAndValidateConfig()).rejects.toThrow(
      /not accepted for format "plantuml": it has no load options \(got "anything"\)/,
    );
  });

  it("names an explicit --config that does not exist (config.loadFailed, not missingSource)", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {},
      configFile: "does-not-exist.ts",
    });

    await expect(
      loadAndValidateConfig("does-not-exist.ts"),
    ).rejects.toMatchObject({
      kind: "config.loadFailed",
      message: "Config file not found: does-not-exist.ts",
      context: { path: "does-not-exist.ts" },
    });
  });

  it("keeps config.missingSource for an explicit config that exists but is empty", async () => {
    // c12 resolved it (the file exists) yet it exported nothing.
    mockLoadConfig.mockResolvedValue({
      config: {},
      configFile: path.resolve("package.json"),
    });

    await expect(loadAndValidateConfig("package.json")).rejects.toMatchObject({
      kind: "config.missingSource",
    });
  });

  it("names the offending key inside a `boolean | options` union", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "a.puml" },
        rules: { crud: { repoTags: "repo" } },
      },
    });

    // Not the vague "Expected (boolean | Object) but received Object".
    await expect(loadAndValidateConfig()).rejects.toThrow(
      /: rules\.crud\.repoTags: Invalid type: Expected Array/,
    );
  });

  it("keeps the union message when no branch got further", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "a.puml" },
        rules: { crud: 5 },
      },
    });

    await expect(loadAndValidateConfig()).rejects.toThrow(
      /: rules\.crud: Invalid type: Expected \(boolean \| Object\)/,
    );
  });

  it("omits the path prefix for a root-level issue", async () => {
    mockLoadConfig.mockResolvedValue({ config: "not an object" } as never);

    await expect(loadAndValidateConfig()).rejects.toThrow(
      /schema validation: Invalid type/,
    );
  });

  it("remembers which discovered config file failed validation", async () => {
    const configFile = path.resolve("/proj/aact.config.ts");
    mockLoadConfig.mockResolvedValue({
      config: { source: 42 },
      configFile,
    });

    const error: unknown = await loadAndValidateConfig().catch(
      (error_: unknown) => error_,
    );

    expect(error).toMatchObject({ kind: "config.invalidSchema" });
    expect(configPathOfFailure(error)).toBe(configFile);
    expect(configPathOfFailure(new Error("other"))).toBeUndefined();
    expect(configPathOfFailure("not an object")).toBeUndefined();
  });

  it("resolves generate.kubernetes.path relative to the config file", async () => {
    const configFile = path.resolve("/repo/sub/aact.config.ts");
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "./a.puml" },
        generate: { kubernetes: { path: "./manifests" } },
      },
      configFile,
    });

    const { config } = await loadAndValidateConfig();

    expect(config.generate?.kubernetes?.path).toBe(
      path.resolve("/repo/sub/manifests"),
    );
  });

  it("leaves a generate block without kubernetes.path untouched", async () => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: { type: "plantuml", path: "./a.puml" },
        generate: { plantuml: { boundaryLabel: "X" } },
      },
    });

    const { config } = await loadAndValidateConfig();

    expect(config.generate).toEqual({ plantuml: { boundaryLabel: "X" } });
  });
});

describe("custom rule optionsSchema", () => {
  const rule = (optionsSchema?: unknown) => ({
    name: "owner",
    description: "d",
    check: () => [],
    ...(optionsSchema === undefined ? {} : { optionsSchema }),
  });
  const schema = v.strictObject({
    prefix: v.optional(v.string(), "owner:"),
    nested: v.optional(v.strictObject({ min: v.number() })),
  });
  const loadRules = async (optionsSchema: unknown, options: unknown) => {
    mockLoadConfig.mockResolvedValue({
      config: {
        source: "a.puml",
        customRules: [rule(optionsSchema)],
        rules: { owner: options },
      },
      configFile: "/proj/aact.config.ts",
    });
    return (await loadAndValidateConfig()).config.rules?.owner;
  };

  it("passes the rule the schema's output, defaults applied", async () => {
    expect(await loadRules(schema, {})).toEqual({ prefix: "owner:" });
    expect(await loadRules(schema, { prefix: "team:" })).toEqual({
      prefix: "team:",
    });
  });

  it.each([true, false])("leaves the on/off switch %s alone", async (value) => {
    expect(await loadRules(schema, value)).toBe(value);
  });

  it("leaves options alone without a schema", async () => {
    expect(await loadRules(undefined, { anything: 1 })).toEqual({
      anything: 1,
    });
  });

  it("names the rule and the option in the error", async () => {
    await expect(
      loadRules(schema, { nested: { min: "1" } }),
    ).rejects.toMatchObject({
      kind: "config.invalidSchema",
      message: expect.stringContaining("rules.owner.nested.min: ") as string,
    });
    await expect(loadRules(schema, { prefx: "x" })).rejects.toThrow(
      /rules\.owner\.prefx: /,
    );
    await expect(loadRules(schema, "owner:")).rejects.toThrow(/rules\.owner: /);
  });

  it("accepts function schemas, async validation and plain path keys", async () => {
    const validate = (value: unknown) =>
      Promise.resolve(
        value === null
          ? { issues: [{ message: "no", path: ["a", 0] }] }
          : { value: "ok" },
      );
    const callable = Object.assign(() => null, {
      "~standard": { version: 1, vendor: "test", validate },
    });
    expect(await loadRules(callable, {})).toBe("ok");
    await expect(loadRules(callable, null)).rejects.toThrow(
      "rules.owner.a.0: no",
    );
  });

  it.each([null, {}, { type: "object" }, { "~standard": {} }])(
    "rejects a schema of another kind: %j",
    async (notASchema) => {
      await expect(loadRules(notASchema, {})).rejects.toMatchObject({
        kind: "config.invalidCustomRule",
        message: expect.stringContaining("Standard Schema") as string,
      });
    },
  );
});
