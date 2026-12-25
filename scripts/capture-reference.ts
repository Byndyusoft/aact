/**
 * Asks the real tools what the files in `test/reference/` mean and stores
 * their answers next to them, for `test/reference/reference.test.ts`:
 *
 *   structurizr/<case>.dsl               structurizr-cli export -format json
 *   plantuml/<case>.puml                 plantuml -preproc
 *   compose/<case>/compose.yaml          docker compose config
 *   kustomize/<case>/kustomization.yaml  kubectl kustomize
 *
 * Needs those tools and `.parser-refs/` (scripts/fetch-parser-refs.sh). CI
 * does not: it reads the stored answers. Run after adding a case:
 *
 *   pnpm reference:capture [structurizr|plantuml|compose|kustomize]
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const REFERENCE = path.join(ROOT, "test/reference");
const C4 = path.join(ROOT, ".parser-refs/C4-PlantUML");
const C4_URL =
  "https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/";

type Json = Record<string, unknown>;

const run = (
  command: string,
  args: readonly string[],
  cwd: string,
  input?: string,
): string => {
  // No variables of this machine: they would end up in the answers.
  const { PATH, HOME, JAVA_HOME } = process.env;
  return execFileSync(command, args, {
    cwd,
    input,
    encoding: "utf8",
    env: { PATH, HOME, JAVA_HOME },
  });
};

const files = (kind: string, extension: string): string[] =>
  readdirSync(path.join(REFERENCE, kind))
    .filter((name) => name.endsWith(extension))
    .map((name) => path.join(REFERENCE, kind, name));

const directories = (kind: string, entry: string): string[] =>
  readdirSync(path.join(REFERENCE, kind))
    .map((name) => path.join(REFERENCE, kind, name))
    .filter(
      (dir) =>
        !path.basename(dir).startsWith("_") &&
        existsSync(path.join(dir, entry)),
    );

const writeJson = (file: string, value: unknown): void => {
  writeFileSync(file, `${JSON.stringify(value, undefined, 2)}\n`);
};

const UUID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/;

/** Only the architecture: no views, no copy of the source, none of the
 *  relationships Structurizr adds between the parents, and no identifiers
 *  it makes up, which are new in every run. */
const withoutImplied = (node: unknown): unknown => {
  if (Array.isArray(node)) {
    return node
      .filter((item: Json) => item.linkedRelationshipId === undefined)
      .map((item) => withoutImplied(item));
  }
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(
        ([key, value]) =>
          key !== "documentation" &&
          !(key === "structurizr.dsl.identifier" && UUID.test(String(value))),
      )
      .map(([key, value]) => [key, withoutImplied(value)]),
  );
};

const structurizr = (): void => {
  for (const file of files("structurizr", ".dsl")) {
    const out = mkdtempSync(path.join(os.tmpdir(), "aact-reference-"));
    try {
      run(
        "structurizr-cli",
        ["export", "-workspace", file, "-format", "json", "-output", out],
        path.dirname(file),
      );
      const [exported] = readdirSync(out);
      const { model } = JSON.parse(
        readFileSync(path.join(out, exported), "utf8"),
      ) as Json;
      writeJson(file.replace(/\.dsl$/, ".expected.json"), {
        model: withoutImplied(model),
      });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }
};

/** `== Label\n//<size:12>[Technology]</size>//\n\nDescription`, where the
 *  `\n` are written out. */
const textsIn = (drawn: string): Json => {
  const [head, ...description] = drawn.split(String.raw`\n\n`);
  const [label, technology] = head.split(/\\n(?:\/\/)?<size:\d+>\[/);
  return {
    label,
    technology: technology?.replace(/\]<\/size>(?:\/\/)?$/, ""),
    description:
      description.length > 0 ? description.join(String.raw`\n\n`) : undefined,
  };
};
const tagsIn = (stereotypes: string): string[] =>
  stereotypes
    .split("<<")
    .slice(1)
    .map((tag) => tag.slice(0, tag.lastIndexOf(">>")));

const NODE = /^\s*(?:rectangle|person|database|queue) "(.*)" (<<.*>>) as (\S+)/;
const ARROW =
  /^\s*(\S+) (<<)?[-.]\S*>> (\S+) ?(<<.*>>)? : (?:\*\*(.*)|<size:0>\.<\/size>)$/;

/** What the C4 macros drew, read back from the expanded diagram. */
const plantuml = (): void => {
  for (const file of files("plantuml", ".puml")) {
    const source = readFileSync(file, "utf8").replace(C4_URL, `${C4}/`);
    const expanded = run(
      "plantuml",
      [`-DRELATIVE_INCLUDE=${C4}`, "-preproc", "-pipe"],
      path.dirname(file),
      source,
    );
    const nodes: Json[] = [];
    const relations: Json[] = [];
    for (const line of expanded.split("\n")) {
      const node = NODE.exec(line);
      if (node) {
        const [, drawn, stereotypes, name] = node;
        nodes.push({
          name,
          ...textsIn(drawn.slice(drawn.indexOf("== ") + 3)),
          tags: tagsIn(stereotypes),
        });
      }
      const arrow = ARROW.exec(line);
      if (arrow) {
        const [, from, isBoth, to, stereotypes, drawn = ""] = arrow;
        const text = {
          ...textsIn(drawn.replace("**", "")),
          tags: tagsIn(stereotypes ?? ""),
        };
        relations.push({ from, to, ...text });
        if (isBoth) relations.push({ from: to, to: from, ...text });
      }
    }
    writeJson(file.replace(/\.puml$/, ".expected.json"), { nodes, relations });
  }
};

const compose = (): void => {
  for (const dir of directories("compose", "compose.yaml")) {
    const config = run(
      "docker",
      ["compose", "config", "--no-path-resolution"],
      dir,
    );
    writeFileSync(path.join(dir, "expected.yaml"), config);
  }
};

const kustomize = (): void => {
  for (const dir of directories("kustomize", "kustomization.yaml")) {
    writeFileSync(
      path.join(dir, "expected.yaml"),
      run("kubectl", ["kustomize", "."], dir),
    );
  }
};

const tools = { structurizr, plantuml, compose, kustomize };
const asked = process.argv.slice(2);
for (const [name, capture] of Object.entries(tools)) {
  if (asked.length > 0 && !asked.includes(name)) continue;
  capture();
  console.log(`✓ ${name}`);
}
