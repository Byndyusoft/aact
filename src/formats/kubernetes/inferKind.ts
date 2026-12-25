import type { ElementKind } from "../../model";
import type { CompiledPattern, ParsedImage } from "../_shared/imageHeuristic";
import {
  inferKindFromImage,
  parseImage,
  technologyLabel,
} from "../_shared/imageHeuristic";
import { getPrimaryContainer } from "./classify";
import { operatorOf } from "./operators";
import type { ParsedManifest } from "./types";

/** Image of the primary container; every field is empty without one. */
const primaryImage = (manifest: ParsedManifest): ParsedImage => {
  const image = getPrimaryContainer(manifest)?.image;
  return parseImage(typeof image === "string" ? image : "");
};

/**
 * Container-image из k8s podSpec → ElementKind через `_shared`
 * heuristic. Если image отсутствует / unknown — `Container` fallback.
 *
 * Из нескольких контейнеров берём главный, см. `getPrimaryContainer`.
 * Ресурс оператора (`operators.ts`) образа не называет — вид известен.
 *
 * StatefulSet с `volumeClaimTemplates` НЕ форсирует ContainerDb —
 * image-keyword разруливает correctly (`image: postgres` → DB
 * независимо от StatefulSet vs Deployment). Когда workload — stateful
 * non-DB (типа Elasticsearch на disk-backed PVC), пользователь
 * добавит `aact.kind: ContainerDb` или нужный override.
 */
export const inferElementKindFromManifest = (
  manifest: ParsedManifest,
  compiled: readonly CompiledPattern[],
): ElementKind => {
  const operator = operatorOf(manifest);
  if (operator) return operator.kind;
  const { baseName, repo } = primaryImage(manifest);
  return inferKindFromImage(baseName, repo, compiled);
};

/**
 * Human-readable technology string из manifest'а — primary container's
 * image без digest. `undefined` если image отсутствует.
 */
export const technologyFromManifest = (
  manifest: ParsedManifest,
): string | undefined => {
  const operator = operatorOf(manifest);
  if (operator) return operator.technology;
  return technologyLabel(primaryImage(manifest)) || undefined;
};
