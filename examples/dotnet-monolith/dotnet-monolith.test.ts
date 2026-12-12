import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { execa, execaSync } from "execa";

import { computeDiff } from "../../src/diff";
import { load as loadModelJson } from "../../src/formats/model-json/load";
import { load as loadPlantuml } from "../../src/formats/plantuml/load";
import type { Model } from "../../src/model";
import { bcIsolationRule } from "../custom-rules/rules/bcIsolation";

const DIR = "examples/dotnet-monolith";
const ARCH = `${DIR}/architecture.puml`;
const ADAPTER = `${DIR}/tools/csproj-to-aact.mjs`;
const BC_OPTIONS = { apiSuffix: "_contracts" } as const;

describe("dotnet-monolith — intended modules vs the .csproj graph", () => {
  let intended: Model;
  let asBuilt: Model;
  let workDir: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "aact-dotnet-monolith-"));
    const output = join(workDir, "as-built.aact.json");

    await execa("node", [
      ADAPTER,
      `${DIR}/solution`,
      output,
      "--boundary",
      "Reservation Monolith",
      "--tags",
      `${DIR}/architecture.tags.json`,
    ]);

    intended = (await loadPlantuml(ARCH)).model;
    asBuilt = (await loadModelJson(output)).model;
  });

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("the adapter names components exactly like the diagram", () => {
    expect(Object.keys(asBuilt.elements).sort()).toEqual(
      Object.keys(intended.elements).sort(),
    );
  });

  it("every edge is tagged with the source it came from", () => {
    const technologies = Object.values(asBuilt.elements).flatMap((element) =>
      element.relations.map((relation) => relation.technology),
    );
    expect(new Set(technologies)).toEqual(new Set(["ProjectReference"]));
  });

  it("the intended architecture keeps modules behind their contracts", () => {
    expect(bcIsolationRule.check(intended, BC_OPTIONS)).toHaveLength(0);
  });

  it("the solution reaches into Inventory.Internal — bcIsolation catches it", () => {
    const violations = bcIsolationRule.check(asBuilt, BC_OPTIONS);
    expect(violations.map((violation) => violation.target)).toEqual(["orders"]);
  });

  it("diff reports the extra reference as one structural change", () => {
    const changes = computeDiff(
      intended,
      asBuilt,
      { source: ARCH, format: "plantuml" },
      { source: "as-built.aact.json", format: "model-json" },
    ).changes;

    const structural = changes.filter(
      (change) => change.severity === "structural",
    );
    expect(structural).toHaveLength(1);
    expect(structural[0]).toMatchObject({
      entity: "relation",
      action: "added",
      from: "orders",
      to: "inventory_internal",
    });
  });
});

// Source 2 needs the .NET SDK. GitHub runners ship it, so CI covers the C#
// adapter; a machine without `dotnet` skips these instead of failing.
const hasDotnet =
  execaSync("dotnet", ["--version"], { reject: false }).exitCode === 0;
// Builds go through MSBuild and NuGet restore — far beyond the 15 s default.
const DOTNET_TIMEOUT = 180_000;

const edgesOf = (model: Model): string[] =>
  Object.values(model.elements)
    .flatMap((element) =>
      element.relations.map((relation) => `${element.name} → ${relation.to}`),
    )
    .sort();

describe.runIf(hasDotnet)(
  "dotnet-monolith — the compiled-assembly graph",
  () => {
    let workDir: string;
    let toolDll: string;

    // `--artifacts-path` keeps bin/ and obj/ of every build out of the repo.
    // It gets its own subfolder: MSBuild drops every source file under the
    // artifacts path from compilation, so a project generated inside it would
    // build empty.
    const artifactsOf = () => join(workDir, "artifacts");
    const build = (project: string) =>
      execa("dotnet", [
        "build",
        project,
        "--artifacts-path",
        artifactsOf(),
        "-nologo",
        "-v",
        "q",
      ]);
    const binOf = (projectName: string) =>
      join(artifactsOf(), "bin", projectName, "debug");
    const toModel = async (assemblyDir: string, output: string) => {
      const run = await execa("dotnet", [toolDll, assemblyDir, output]);
      return { model: (await loadModelJson(output)).model, stderr: run.stderr };
    };

    beforeAll(async () => {
      workDir = await mkdtemp(join(tmpdir(), "aact-dotnet-assemblies-"));
      await build(`${DIR}/tools/assembly-to-aact`);
      toolDll = join(binOf("AssemblyToAact"), "assembly-to-aact.dll");
      await build(`${DIR}/solution/Orders/Orders.csproj`);
    }, DOTNET_TIMEOUT);

    afterAll(async () => {
      await rm(workDir, { recursive: true, force: true });
    });

    it("names components like the diagram and keeps only used references", async () => {
      const intended = (await loadPlantuml(ARCH)).model;
      const output = join(workDir, "compiled.aact.json");
      await execa("dotnet", [
        toolDll,
        binOf("Orders"),
        output,
        "--boundary",
        "Reservation Monolith",
        "--tags",
        `${DIR}/architecture.tags.json`,
      ]);
      const compiled = (await loadModelJson(output)).model;

      expect(Object.keys(compiled.elements).sort()).toEqual(
        Object.keys(intended.elements).sort(),
      );
      // The compiler drops the unused Inventory.Contracts reference of Orders.
      expect(edgesOf(compiled)).toEqual([
        "inventory_internal → inventory_contracts",
        "orders → inventory_internal",
      ]);
    });

    it("leaves out DLLs that deps.json does not list as projects", async () => {
      // An app's bin/ also holds its NuGet packages; a stray DLL stands in.
      const appBin = join(workDir, "app-bin");
      await cp(binOf("Orders"), appBin, { recursive: true });
      await copyFile(
        join(appBin, "Inventory.Contracts.dll"),
        join(appBin, "Vendor.Logging.dll"),
      );

      const { model } = await toModel(appBin, join(workDir, "app.aact.json"));
      expect(Object.keys(model.elements).sort()).toEqual([
        "inventory_contracts",
        "inventory_internal",
        "orders",
      ]);
    });

    it("without deps.json takes every DLL and says so", async () => {
      const bareBin = join(workDir, "bare-bin");
      await cp(binOf("Orders"), bareBin, { recursive: true });
      await rm(join(bareBin, "Orders.deps.json"));

      const { model, stderr } = await toModel(
        bareBin,
        join(workDir, "bare.aact.json"),
      );
      expect(Object.keys(model.elements)).toHaveLength(3);
      expect(stderr).toContain("deps.json");
    });

    it(
      "names modules exactly like csproj-to-aact, repeated separators included",
      async () => {
        const solution = join(workDir, "separators");
        const project = async (name: string, csproj: string, code: string) => {
          await mkdir(join(solution, name), { recursive: true });
          await writeFile(join(solution, name, `${name}.csproj`), csproj);
          await writeFile(join(solution, name, `${name}.cs`), code);
        };
        const sdk = (body = "") =>
          `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>${body}</Project>`;
        await project(
          "Shop_.Core",
          sdk(),
          "namespace Shop.Core; public static class Clock { public static int Now() => 42; }",
        );
        await project(
          "Shop.Api",
          sdk(
            `<ItemGroup><ProjectReference Include="../Shop_.Core/Shop_.Core.csproj" /></ItemGroup>`,
          ),
          "namespace Shop.Api; public static class Api { public static int Ping() => Shop.Core.Clock.Now(); }",
        );
        await build(join(solution, "Shop.Api", "Shop.Api.csproj"));

        const declaredPath = join(workDir, "separators-declared.aact.json");
        await execa("node", [ADAPTER, solution, declaredPath]);
        const declared = (await loadModelJson(declaredPath)).model;
        const { model: compiled } = await toModel(
          binOf("Shop.Api"),
          join(workDir, "separators-compiled.aact.json"),
        );

        expect(Object.keys(declared.elements).sort()).toEqual([
          "shop_api",
          "shop_core",
        ]);
        expect(Object.keys(compiled.elements).sort()).toEqual(
          Object.keys(declared.elements).sort(),
        );
        expect(edgesOf(compiled)).toEqual(edgesOf(declared));
      },
      DOTNET_TIMEOUT,
    );
  },
);
