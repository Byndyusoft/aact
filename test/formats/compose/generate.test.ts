import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";
import YAML from "yaml";

import { generate } from "../../../src/formats/compose/generate";
import { load } from "../../../src/formats/compose/load";
import type { Model } from "../../../src/model";
import type { ElementSpec } from "../../helpers/makeModel";
import { makeModel } from "../../helpers/makeModel";

/**
 * Compose generator tests.
 *
 * Покрывают три класса behaviour'ов:
 *  1. Classification — кто попадает в `services:`, в `models:`, и
 *     кого мы выбрасываем (Person / external non-AI System).
 *  2. Image inference — technology → image, default образа для
 *     ContainerDb / ContainerQueue, build-only сервисы.
 *  3. Round-trip — `load(generate(M))` для core полей даёт Model
 *     эквивалентную исходной (имена, kinds, depends_on, AI models).
 *
 * Тесты избегают snapshot'ов поверх raw YAML строки — parse'ят
 * output через `YAML.parse` и проверяют семантику. Это устойчиво к
 * cosmetic'у формата (whitespace / quote style) и держит focus на
 * round-trip contract'е, а не текстовом выводе.
 */

const buildOutput = (elements: ElementSpec[], workspace?: { name: string }) => {
  const partial = workspace ? { workspace } : {};
  const model: Model = { ...makeModel({ elements }), ...partial };
  const output = generate(model);
  expect(output.files).toHaveLength(1);
  expect(output.files[0].path).toBe("compose.yml");
  return {
    raw: output.files[0].content,
    parsed: YAML.parse(output.files[0].content) as Record<string, unknown>,
  };
};

describe("compose generate — names that are no valid keys", () => {
  it("writes a valid key and keeps the name", async () => {
    const service = (name: string, ...to: string[]) => ({
      name,
      relations: to.map((target) => ({ to: target })),
    });
    const llm = (name: string) => ({
      name,
      kind: "System" as const,
      external: true,
      technology: "AI model",
      description: "ai/x",
    });
    const source = makeModel({
      elements: [
        service("web", "Pay Svc", "Pay-Svc", "Pay/Svc", "оплата", "big llm"),
        service("Pay Svc"),
        service("Pay-Svc"),
        service("Pay/Svc"),
        service("оплата", "Pay Svc"),
        service("склад"),
        service("big-llm"),
        llm("big llm"),
        llm("ok.llm"),
      ],
    });
    const { files, issues } = generate(source);
    const parsed = YAML.parse(files[0].content) as {
      services: Record<string, { depends_on?: string[]; models?: string[] }>;
      models: Record<string, unknown>;
    };
    for (const key of [
      ...Object.keys(parsed.services),
      ...Object.keys(parsed.models),
    ]) {
      expect(key).toMatch(/^[a-zA-Z0-9._-]+$/);
    }
    expect(Object.keys(parsed.services).toSorted()).toEqual(
      [
        "Pay-Svc",
        "Pay-Svc-2",
        "Pay-Svc-3",
        "big-llm",
        "service",
        "service-2",
        "web",
      ].toSorted(),
    );
    expect(Object.keys(parsed.models)).toEqual(["big-llm-2", "ok.llm"]);
    expect(issues?.find((i) => i.code === "models-renamed")).toMatchObject({
      subjects: ["big llm"],
    });

    const dir = await mkdtemp(path.join(tmpdir(), "aact-keys-"));
    const file = path.join(dir, "compose.yml");
    await writeFile(file, files[0].content);
    const { model, issues: loaded } = await load(file);
    expect(loaded).toEqual([]);
    const targets = (name: string) =>
      model.elements[name].relations.map((r) => r.to).toSorted();
    expect(Object.keys(model.elements).toSorted()).toEqual(
      Object.keys(source.elements)
        .map((name) => (name === "big llm" ? "big-llm-2" : name))
        .toSorted(),
    );
    expect(targets("web")).toEqual(
      ["Pay Svc", "Pay-Svc", "Pay/Svc", "big-llm-2", "оплата"].toSorted(),
    );
    expect(targets("оплата")).toEqual(["Pay Svc"]);
    expect(generate(model).files).toEqual(files);
  });
});

describe("compose generate — literal $", () => {
  const TEXT = "Reads ${TOKEN}, ${a b} and $q, costs $5 or $$6";

  it("is doubled in every value and loads back the same", async () => {
    const source = makeModel({
      elements: [
        {
          name: "api",
          label: "$API",
          description: TEXT,
          technology: "org/api:$v",
          tags: ["$paid"],
          link: "https://x/?$q=1",
          relations: [{ to: "llm" }],
        },
        {
          name: "llm",
          kind: "System",
          external: true,
          technology: "AI model",
          description: "ai/$x",
        },
      ],
    });
    const { content } = generate({ ...source, workspace: { name: "$hop" } })
      .files[0];
    // An image may hold a variable, nothing else does here.
    expect(
      content.replaceAll("$$", "").replaceAll("image: org/api:$v", ""),
    ).not.toContain("$");

    const dir = await mkdtemp(path.join(tmpdir(), "aact-dollar-"));
    const file = path.join(dir, "compose.yml");
    await writeFile(file, content);
    const { model } = await load(file);
    expect(model.workspace?.name).toBe("$hop");
    expect(model.elements.llm.description).toBe("ai/$x");
    expect(model.elements.api).toMatchObject({
      label: "$API",
      description: TEXT,
      technology: "org/api:$v",
      tags: ["$paid"],
      link: "https://x/?$q=1",
    });
  });
});

describe("compose generate — project name", () => {
  const generated = (name: string) => {
    const output = generate({
      ...makeModel({ elements: [{ name: "a" }] }),
      workspace: { name },
    });
    const parsed = YAML.parse(output.files[0].content) as { name: string };
    return { name: parsed.name, issues: output.issues };
  };

  it.each(["Магазин", "_-_", "$"])("drops %s and says so", (name) => {
    expect(generated(name)).toEqual({
      name: "",
      issues: [
        expect.objectContaining({
          code: "workspace-name-dropped",
          subjects: [name],
        }),
      ],
    });
  });

  it.each(["Shop", "Магазин 2", "_x"])("keeps %s", (name) => {
    expect(generated(name)).toEqual({ name, issues: undefined });
  });
});

describe("compose generate — text for a YAML 1.1 reader", () => {
  // Each one is a number, a boolean, null or a date for Docker.
  const TEXTS =
    "1_000 2024_01 0b11 -0B11 0X1F 0o17 0777 1_0.5 .5_0 1e_3 1. 2024-01-01 2024-1-2 true TRUE null .inf yes Off n";

  it.each(TEXTS.split(" "))("quotes %s", (text) => {
    const { raw, parsed } = buildOutput([
      {
        name: text,
        label: "A",
        description: text,
        relations: [{ to: "b" }],
      },
      { name: "b", relations: [{ to: text }] },
    ]);
    expect(raw).toContain(`\n  "${text}":\n`);
    expect(raw).toContain(`- "${text}"\n`);
    expect(raw).toContain(`aact.description: "${text}"\n`);
    expect(Object.keys(parsed.services as object).toSorted()).toEqual(
      [text, "b"].toSorted(),
    );
  });

  it.each([
    "2024-01-01T10:00:00Z",
    "2024-01-01 10:00:00.5 +03:00",
    "2024-01-01t10:00:00",
    "22:30",
  ])("quotes the label %s", (text) => {
    expect(buildOutput([{ name: "a", description: text }]).raw).toContain(
      `aact.description: "${text}"\n`,
    );
  });

  it.each(["_1", "0x", "1_a", "16-alpine", "1.2.3", "2024-01-01 release"])(
    "leaves %s as it is",
    (text) => {
      expect(buildOutput([{ name: "a", description: text }]).raw).toContain(
        `aact.description: ${text}\n`,
      );
    },
  );
});

describe("compose generate — variables in an image", () => {
  it.each([
    ["reg/api:${TAG}", "reg/api:${TAG}"],
    ["$REG/Api:$TAG", "$REG/api:$TAG"],
    ["${REG:-Docker.io}/api", "${REG:-Docker.io}/api"],
    ["reg/Api:${TAG:-${Def:-1.0}}", "reg/api:${TAG:-${Def:-1.0}}"],
    ["reg/api:${TAG:-{}", "reg/api:${TAG:-{}"],
    ["reg/api:${TAG:-${Def:-{x}}}", "reg/api:${TAG:-${Def:-{x}}}"],
    // No references.
    ["reg/api:${a:-${b!}${c}}", "reg/api:$${a:-$${b!}${c}}"],
    ["reg/api:${a:-x", "reg/api:$${a:-x"],
    ["reg/api:$5", "reg/api:$$5"],
    ["reg/api:${a-}${x!}", "reg/api:${a-}$${x!}"],
  ])("writes %s as a reference and loads it back", async (tech, image) => {
    const { content } = generate(
      makeModel({ elements: [{ name: "api", technology: tech }] }),
    ).files[0];
    const { services } = YAML.parse(content) as {
      services: Record<string, { image: string }>;
    };
    expect(services.api.image).toBe(image);
    const dir = await mkdtemp(path.join(tmpdir(), "aact-image-"));
    const file = path.join(dir, "compose.yml");
    await writeFile(file, content);
    const { model } = await load(file);
    expect(model.elements.api.technology).toBe(tech);
    expect(generate(model).files[0].content).toContain(`image: ${image}`);
  });

  it("writes them in the reference of an AI model, too", () => {
    const { content } = generate(
      makeModel({
        elements: [
          {
            name: "llm",
            kind: "System",
            external: true,
            technology: "AI model",
            description: "ai/${MODEL}:$5",
          },
        ],
      }),
    ).files[0];
    expect(content).toContain("model: ai/${MODEL}:$$5");
  });

  it.each([
    ["ai/$$x", "ai/$$x", ["model-dollar-ambiguous"]],
    ["ai/$$5", "ai/$$5", []],
    ["ai/${M}", "ai/${M}", ["model-dollar-ambiguous"]],
    ["ai/x:${M:-2}", "ai/x:2", []],
  ])("keeps the AI model %s of a Compose file", async (from, to, codes) => {
    const dir = await mkdtemp(path.join(tmpdir(), "aact-model-"));
    const file = path.join(dir, "compose.yml");
    await writeFile(
      file,
      `services: { api: { image: "a:1", models: [llm] } }\nmodels: { llm: { model: "${from}" } }`,
    );
    const { files, issues } = generate((await load(file)).model);
    const { models } = YAML.parse(files[0].content) as {
      models: Record<string, { model: string }>;
    };
    expect(models.llm.model).toBe(to);
    expect((issues ?? []).map(({ code }) => code)).toEqual(codes);
  });

  it("names an AI model whose default does not load back", () => {
    const { files, issues } = generate(
      makeModel({
        elements: [
          {
            name: "llm",
            kind: "System",
            external: true,
            technology: "AI model",
            description: "ai/${M:-x}",
          },
        ],
      }),
    );
    expect(files[0].content).toContain("model: ai/${M:-x}");
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: "model-default-applied",
        subjects: ["llm"],
      }),
    );
  });
});

describe("compose generate — classification", () => {
  it("emits header even for empty model", () => {
    const output = generate(makeModel({}));
    expect(output.files).toHaveLength(1);
    expect(output.files[0].path).toBe("compose.yml");
    expect(output.files[0].content).toContain("Generated by aact");
    // Empty model => only the (empty) project name
    expect(YAML.parse(output.files[0].content)).toEqual({ name: "" });
  });

  it("includes only non-Person internal Elements as services", () => {
    const { parsed } = buildOutput([
      { name: "api" },
      { name: "ops", kind: "Person" },
      { name: "stripe", kind: "System", external: true },
    ]);
    const services = parsed.services as Record<string, unknown>;
    expect(Object.keys(services)).toEqual(["api"]);
  });

  it("emits AI-model Elements into top-level models block", () => {
    const { parsed } = buildOutput([
      {
        name: "api",
        relations: [{ to: "llama3" }],
      },
      {
        name: "llama3",
        kind: "System",
        external: true,
        technology: "AI model",
        description: "ai/llama3.2",
      },
    ]);
    const models = parsed.models as Record<string, { model: string }>;
    expect(models).toEqual({ llama3: { model: "ai/llama3.2" } });
    const services = parsed.services as Record<
      string,
      { models?: readonly string[] }
    >;
    expect(services.api.models).toEqual(["llama3"]);
  });

  it("emits workspace.name as top-level compose name", () => {
    const { parsed } = buildOutput([{ name: "api" }], { name: "shop-app" });
    expect(parsed.name).toBe("shop-app");
  });

  it("sorts services alphabetically (deterministic output)", () => {
    const { raw } = buildOutput([
      { name: "zeta" },
      { name: "alpha" },
      { name: "mu" },
    ]);
    const order = ["alpha:", "mu:", "zeta:"].map((k) => raw.indexOf(k));
    expect(order).toEqual([...order].toSorted((a, b) => a - b));
  });

  it("produces byte-identical output across runs (determinism)", () => {
    const model = makeModel({
      elements: [
        { name: "api", relations: [{ to: "db" }] },
        { name: "db", kind: "ContainerDb" },
      ],
    });
    expect(generate(model).files[0].content).toBe(
      generate(model).files[0].content,
    );
  });
});

describe("compose generate — image inference", () => {
  it("uses technology as image when it looks like a ref", () => {
    const { parsed } = buildOutput([
      { name: "api", technology: "node:20-alpine" },
    ]);
    const svc = (parsed.services as Record<string, { image: string }>).api;
    expect(svc.image).toBe("node:20-alpine");
  });

  it("lowercases technology image ref", () => {
    const { parsed } = buildOutput([{ name: "api", technology: "Node:20" }]);
    expect(
      (parsed.services as Record<string, { image: string }>).api.image,
    ).toBe("node:20");
  });

  it("uses build context and preserves technology for Container without parseable technology", () => {
    const { parsed } = buildOutput([{ name: "api", technology: "Next.js 14" }]);
    const svc = (
      parsed.services as Record<
        string,
        {
          build?: { context: string };
          image?: string;
          labels?: Record<string, string>;
        }
      >
    ).api;
    expect(svc.image).toBeUndefined();
    expect(svc.build).toEqual({ context: "." });
    expect(svc.labels?.["aact.technology"]).toBe("Next.js 14");
  });

  it("uses build context for Container when technology is absent", () => {
    const { parsed } = buildOutput([{ name: "api" }]);
    const svc = (
      parsed.services as Record<
        string,
        { build?: { context: string }; image?: string }
      >
    ).api;
    expect(svc.image).toBeUndefined();
    expect(svc.build).toEqual({ context: "." });
  });

  it("does not invent an image (or a technology) for a ContainerDb / ContainerQueue without one", () => {
    const { parsed } = buildOutput([
      { name: "db", kind: "ContainerDb" },
      { name: "bus", kind: "ContainerQueue" },
    ]);
    const services = parsed.services as Record<
      string,
      { image?: string; build?: unknown; labels?: Record<string, string> }
    >;
    expect(services.db).toEqual({
      build: { context: "." },
      labels: { "aact.label": "db", "aact.kind": "ContainerDb" },
    });
    expect(services.bus.image).toBeUndefined();
    expect(services.bus.labels?.["aact.kind"]).toBe("ContainerQueue");
  });

  it("treats a bare technology label as a label, not an image", () => {
    const { parsed } = buildOutput([
      { name: "bus", kind: "ContainerQueue", technology: "Kafka" },
      { name: "web", technology: "React" },
      { name: "cache", kind: "ContainerDb", technology: "redis" },
    ]);
    const services = parsed.services as Record<
      string,
      { image?: string; labels?: Record<string, string> }
    >;
    for (const svc of Object.values(services)) {
      expect(svc.image).toBeUndefined();
    }
    expect(services.bus.labels?.["aact.technology"]).toBe("Kafka");
    expect(services.web.labels?.["aact.technology"]).toBe("React");
    expect(services.cache.labels?.["aact.kind"]).toBe("ContainerDb");
  });

  it("pins the technology only when the image does not spell it exactly", () => {
    const { parsed } = buildOutput([
      { name: "a", kind: "ContainerDb", technology: "postgres:16" },
      { name: "b", technology: "Node:20" },
    ]);
    const services = parsed.services as Record<
      string,
      { image?: string; labels?: Record<string, string> }
    >;
    expect(services.a.image).toBe("postgres:16");
    expect(services.a.labels?.["aact.technology"]).toBeUndefined();
    expect(services.a.labels?.["aact.kind"]).toBeUndefined();
    expect(services.b.image).toBe("node:20");
    expect(services.b.labels?.["aact.technology"]).toBe("Node:20");
  });

  it("preserves registry-prefixed image refs", () => {
    const { parsed } = buildOutput([
      { name: "api", technology: "ghcr.io/org/api:v1.2" },
    ]);
    expect(
      (parsed.services as Record<string, { image: string }>).api.image,
    ).toBe("ghcr.io/org/api:v1.2");
  });
});

describe("compose generate — relations", () => {
  it("emits depends_on for internal relations only", () => {
    const { parsed } = buildOutput([
      {
        name: "api",
        relations: [{ to: "db" }, { to: "stripe" }, { to: "alice" }],
      },
      { name: "db", kind: "ContainerDb" },
      { name: "stripe", kind: "System", external: true },
      { name: "alice", kind: "Person" },
    ]);
    const api = (parsed.services as Record<string, { depends_on: string[] }>)
      .api;
    expect(api.depends_on).toEqual(["db"]);
  });

  it("sorts depends_on alphabetically", () => {
    const { parsed } = buildOutput([
      {
        name: "api",
        relations: [{ to: "z" }, { to: "a" }, { to: "m" }],
      },
      { name: "z" },
      { name: "a" },
      { name: "m" },
    ]);
    expect(
      (parsed.services as Record<string, { depends_on: string[] }>).api
        .depends_on,
    ).toEqual(["a", "m", "z"]);
  });

  it("omits depends_on when no relations", () => {
    const { parsed } = buildOutput([{ name: "api" }]);
    const api = (parsed.services as Record<string, { depends_on?: unknown }>)
      .api;
    expect(api.depends_on).toBeUndefined();
  });
});

describe("compose generate — labels (round-trip metadata)", () => {
  it("emits aact.description when present", () => {
    const { parsed } = buildOutput([
      { name: "api", description: "Public REST API" },
    ]);
    const api = (
      parsed.services as Record<string, { labels: Record<string, string> }>
    ).api;
    expect(api.labels["aact.description"]).toBe("Public REST API");
  });

  it("joins tags with commas in aact.tags", () => {
    const { parsed } = buildOutput([
      { name: "api", tags: ["public", "tier-1"] },
    ]);
    const api = (
      parsed.services as Record<string, { labels: Record<string, string> }>
    ).api;
    expect(api.labels["aact.tags"]).toBe("public,tier-1");
  });

  it("emits aact.link when set", () => {
    const { parsed } = buildOutput([
      { name: "api", link: "https://docs.example.com/api" },
    ]);
    expect(
      (parsed.services as Record<string, { labels: Record<string, string> }>)
        .api.labels["aact.link"],
    ).toBe("https://docs.example.com/api");
  });

  it("emits aact.label only when label diverges from humanize(name)", () => {
    // Loader compose canonicalizes label через `humanize(name)`. Тест
    // эмитит две модели — одну с canonical label (round-trip stable),
    // другую с custom label (требует aact.label чтобы сохранить).
    const { parsed } = buildOutput([
      { name: "api-gateway", label: "API Gateway" }, // canonical (acronym-aware)
      { name: "auth-svc", label: "Authentication" }, // custom
    ]);
    const services = parsed.services as Record<
      string,
      { labels?: Record<string, string> }
    >;
    expect(services["api-gateway"].labels?.["aact.label"]).toBeUndefined();
    expect(services["auth-svc"].labels?.["aact.label"]).toBe("Authentication");
  });

  it("emits aact.kind for Component-family kinds", () => {
    const { parsed } = buildOutput([
      { name: "auth", kind: "Component" },
      { name: "auth-db", kind: "ComponentDb" },
    ]);
    const services = parsed.services as Record<
      string,
      { labels: Record<string, string> }
    >;
    expect(services.auth.labels["aact.kind"]).toBe("Component");
    expect(services["auth-db"].labels["aact.kind"]).toBe("ComponentDb");
  });

  it("skips aact.kind for ContainerDb when technology hints DB engine", () => {
    const { parsed } = buildOutput([
      { name: "db", kind: "ContainerDb", technology: "postgres:16" },
    ]);
    const db = (
      parsed.services as Record<string, { labels?: Record<string, string> }>
    ).db;
    expect(db.labels?.["aact.kind"]).toBeUndefined();
  });

  it("emits aact.kind for ContainerDb when technology is non-suggestive", () => {
    const { parsed } = buildOutput([
      { name: "db", kind: "ContainerDb", technology: "custom-store:1" },
    ]);
    expect(
      (parsed.services as Record<string, { labels: Record<string, string> }>).db
        .labels["aact.kind"],
    ).toBe("ContainerDb");
  });

  it("respects custom label prefix via options", () => {
    const model = makeModel({
      elements: [{ name: "api", description: "Public API" }],
    });
    const output = generate(model, { labels: { prefix: "arch" } });
    const parsed = YAML.parse(output.files[0].content) as {
      services: Record<string, { labels: Record<string, string> }>;
    };
    expect(parsed.services.api.labels["arch.description"]).toBe("Public API");
    expect(parsed.services.api.labels["aact.description"]).toBeUndefined();
  });
});

describe("compose generate — round-trip via loader", () => {
  it("load(generate(M)) preserves services, kinds, and depends_on", async () => {
    const { composeFormat } = await import("../../../src/formats/compose");

    const model: Model = {
      ...makeModel({
        elements: [
          {
            name: "api",
            description: "Public REST API",
            technology: "node:20",
            relations: [{ to: "db" }, { to: "cache" }],
          },
          {
            name: "db",
            kind: "ContainerDb",
            technology: "postgres:16",
          },
          {
            name: "cache",
            kind: "ContainerDb",
            technology: "redis:7",
          },
        ],
      }),
      workspace: { name: "demo-app" },
    };

    const generated = generate(model);
    expect(generated.files).toHaveLength(1);

    // Round-trip через physical FS — loader читает с диска.
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "aact-compose-rt-"));
    const composePath = join(dir, "compose.yml");
    await writeFile(composePath, generated.files[0].content, "utf8");

    if (!composeFormat.load) throw new Error("compose has no load");
    const { model: loaded, issues } = await composeFormat.load(composePath);

    expect(issues.filter((i) => i.kind !== "loader-warning")).toEqual([]);
    expect(Object.keys(loaded.elements).toSorted()).toEqual([
      "api",
      "cache",
      "db",
    ]);
    expect(loaded.elements.api.kind).toBe("Container");
    expect(loaded.elements.db.kind).toBe("ContainerDb");
    expect(loaded.elements.cache.kind).toBe("ContainerDb");
    expect(loaded.elements.api.description).toBe("Public REST API");
    expect(loaded.elements.api.relations.map((r) => r.to).toSorted()).toEqual([
      "cache",
      "db",
    ]);
    expect(loaded.workspace?.name).toBe("demo-app");
  });

  it("round-trip preserves AI-model declarations and references", async () => {
    const { composeFormat } = await import("../../../src/formats/compose");
    const model: Model = makeModel({
      elements: [
        {
          name: "api",
          relations: [{ to: "llama3" }],
        },
        {
          name: "llama3",
          kind: "System",
          external: true,
          technology: "AI model",
          description: "ai/llama3.2",
        },
      ],
    });

    const generated = generate(model);
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "aact-compose-rt-ai-"));
    const composePath = join(dir, "compose.yml");
    await writeFile(composePath, generated.files[0].content, "utf8");

    if (!composeFormat.load) throw new Error("compose has no load");
    const { model: loaded } = await composeFormat.load(composePath);

    expect(loaded.elements.llama3?.external).toBe(true);
    expect(loaded.elements.llama3?.technology).toBe("AI model");
    expect(loaded.elements.llama3?.description).toBe("ai/llama3.2");
    expect(loaded.elements.api?.relations.map((r) => r.to)).toContain("llama3");
  });
});

describe("compose generate — issues for what is not represented", () => {
  it("reports no issues when the whole model is represented", () => {
    const output = generate(
      makeModel({
        elements: [
          { name: "api", relations: [{ to: "db" }, { to: "llama" }] },
          { name: "db", kind: "ContainerDb" },
          {
            name: "llama",
            kind: "System",
            external: true,
            technology: "AI model",
          },
        ],
      }),
    );
    expect(output.issues).toBeUndefined();
  });

  it("lists relations whose details have no place in depends_on", () => {
    const { issues } = generate(
      makeModel({
        elements: [
          {
            name: "api",
            relations: [
              { to: "a", description: "reads" },
              { to: "b", technology: "HTTP" },
              { to: "c", tags: ["async"] },
              { to: "d", link: "https://x" },
              // What the loader itself writes, or nothing at all.
              { to: "e", description: "depends on" },
              { to: "f" },
              { to: "llm", description: "uses AI model" },
            ],
          },
          ...["a", "b", "c", "d", "e", "f"].map((name) => ({ name })),
          {
            name: "llm",
            kind: "System",
            external: true,
            technology: "AI model",
          },
        ],
      }),
    );
    expect(issues?.map((i) => [i.code, i.subjects])).toEqual([
      [
        "relation-details-dropped",
        ["api -> a", "api -> b", "api -> c", "api -> d"],
      ],
    ]);
  });

  it("lists persons, external systems, their relations and boundaries", () => {
    const output = generate(
      makeModel({
        elements: [
          { name: "user", kind: "Person", relations: [{ to: "api" }] },
          {
            name: "api",
            relations: [{ to: "stripe" }, { to: "db" }, { to: "user" }],
          },
          { name: "db", kind: "ContainerDb" },
          {
            name: "stripe",
            kind: "System",
            external: true,
            relations: [{ to: "api" }],
          },
          { name: "mail", kind: "System", external: true },
        ],
        boundaries: [{ name: "shop", elementNames: ["api", "db"] }],
      }),
    );
    expect(output.issues).toEqual([
      {
        source: "compose",
        code: "persons-dropped",
        message: expect.stringContaining("not emitted: user"),
        subjects: ["user"],
      },
      {
        source: "compose",
        code: "external-elements-dropped",
        message: expect.stringContaining("not emitted: mail, stripe"),
        subjects: ["mail", "stripe"],
      },
      {
        source: "compose",
        code: "relations-dropped",
        message: expect.any(String),
        subjects: [
          "api -> stripe",
          "api -> user",
          "stripe -> api",
          "user -> api",
        ],
      },
      {
        source: "compose",
        code: "boundaries-dropped",
        message: expect.stringContaining("not emitted: shop"),
        subjects: ["shop"],
      },
    ]);
    // The represented part still generates.
    const parsed = YAML.parse(output.files[0].content) as {
      services: Record<string, { depends_on?: string[] }>;
    };
    expect(Object.keys(parsed.services).toSorted()).toEqual(["api", "db"]);
    expect(parsed.services.api.depends_on).toEqual(["db"]);
  });
});
