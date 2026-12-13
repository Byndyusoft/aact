import module from "node:module";

// Node keeps compiled bytecode of aact's modules between runs (in the OS
// temp dir, or NODE_COMPILE_CACHE). It must be on before the rest of the
// CLI loads, hence the dynamic import. Available since Node 22.8, so it
// is optional-chained for 22.0–22.7; it never throws.
module.enableCompileCache?.();

await import("./root");
