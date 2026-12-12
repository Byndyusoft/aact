// assembly-to-aact — turn compiled .NET assemblies into an aact Model by
// reading AssemblyReference metadata straight from the PE files.
//
// This is the *compiled* dependency graph: what survived the build. A
// ProjectReference that nobody uses does not end up here, so this view answers
// "does the code actually depend on it?" — see csproj-to-aact.mjs for the
// declared view.
//
// Usage:
//   dotnet run --project tools/assembly-to-aact -- <assembly-dir> <output.aact.json>
//                                                  [--boundary <label>] [--tags <file>]
//
// Your own modules are the projects `*.deps.json` in <assembly-dir> lists as
// `"type": "project"`, matched to DLLs by file name. The bin/ of an app or a
// web service also holds the framework bits and every NuGet package; those are
// left out, and so are references to them.

using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using System.Text.RegularExpressions;

if (args.Length < 2)
{
    Console.Error.WriteLine(
        "Usage: assembly-to-aact <assembly-dir> <output.aact.json> [--boundary <label>] [--tags <file>]");
    return 2;
}

var assemblyDirectory = args[0];
var outputPath = Path.GetFullPath(args[1]);
var boundaryLabel = "Monolith";
var tagsByProject = new Dictionary<string, string[]>();

for (var i = 2; i < args.Length - 1; i++)
{
    if (args[i] == "--boundary") boundaryLabel = args[++i];
    else if (args[i] == "--tags")
        tagsByProject = JsonSerializer.Deserialize<Dictionary<string, string[]>>(
            File.ReadAllText(args[++i])) ?? tagsByProject;
}

// Stable element id: `Inventory.Contracts` → `inventory_contracts`. A run of
// separators collapses into one `_` (`Shop_.Core` → `shop_core`), exactly as
// idOf in csproj-to-aact.mjs — otherwise the two graphs cannot be compared.
static string IdOf(string assemblyName) =>
    Regex.Replace(assemblyName.ToLowerInvariant(), "[^a-z0-9]+", "_").Trim('_');

// Project names from every `*.deps.json` in the directory, or null when there
// is none (GenerateDependencyFile=false, or a hand-picked folder of DLLs).
static HashSet<string>? ProjectsFromDepsJson(string directory)
{
    var depsFiles = Directory.GetFiles(directory, "*.deps.json");
    if (depsFiles.Length == 0) return null;

    var projects = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (var depsFile in depsFiles)
    {
        using var deps = JsonDocument.Parse(File.ReadAllText(depsFile));
        if (!deps.RootElement.TryGetProperty("libraries", out var libraries)) continue;
        foreach (var library in libraries.EnumerateObject())
        {
            // Keys look like "Inventory.Contracts/1.0.0".
            if (library.Value.TryGetProperty("type", out var type) && type.GetString() == "project")
                projects.Add(library.Name.Split('/')[0]);
        }
    }
    return projects;
}

static string[] ReferencesOf(string assemblyPath)
{
    using var stream = File.OpenRead(assemblyPath);
    using var peReader = new PEReader(stream);
    var metadata = peReader.GetMetadataReader();
    return metadata.AssemblyReferences
        .Select(handle => metadata.GetString(metadata.GetAssemblyReference(handle).Name))
        .ToArray();
}

var projects = ProjectsFromDepsJson(assemblyDirectory);
if (projects is null)
    Console.Error.WriteLine(
        $"warning: no *.deps.json in {assemblyDirectory} — every DLL becomes a module, NuGet packages included");

var ownAssemblies = Directory.GetFiles(assemblyDirectory, "*.dll")
    .Where(path => projects is null || projects.Contains(Path.GetFileNameWithoutExtension(path)))
    .ToDictionary(path => Path.GetFileNameWithoutExtension(path)!, path => path);

var elements = new Dictionary<string, object>();
var edgeCount = 0;
foreach (var (assemblyName, assemblyPath) in ownAssemblies.OrderBy(pair => pair.Key))
{
    var relations = ReferencesOf(assemblyPath)
        .Where(ownAssemblies.ContainsKey)
        .OrderBy(name => name)
        .Select(name => new
        {
            to = IdOf(name),
            description = "",
            tags = Array.Empty<string>(),
            technology = "AssemblyReference",
        })
        .ToArray();

    edgeCount += relations.Length;
    elements[IdOf(assemblyName)] = new
    {
        name = IdOf(assemblyName),
        label = assemblyName,
        kind = "Component",
        external = false,
        description = "",
        technology = "dotnet",
        tags = tagsByProject.TryGetValue(assemblyName, out var tags) ? tags : [],
        relations,
    };
}

var boundaryId = IdOf(boundaryLabel);
var model = new
{
    elements,
    boundaries = new Dictionary<string, object>
    {
        [boundaryId] = new
        {
            name = boundaryId,
            label = boundaryLabel,
            kind = "Container",
            tags = Array.Empty<string>(),
            elementNames = elements.Keys.ToArray(),
            boundaryNames = Array.Empty<string>(),
        },
    },
    rootBoundaryNames = new[] { boundaryId },
};

Directory.CreateDirectory(Path.GetDirectoryName(outputPath)!);
File.WriteAllText(
    outputPath,
    JsonSerializer.Serialize(
        new { schemaVersion = 1, model },
        new JsonSerializerOptions { WriteIndented = true }) + Environment.NewLine);

Console.WriteLine($"{elements.Count} assemblies, {edgeCount} references → {outputPath}");
return 0;
