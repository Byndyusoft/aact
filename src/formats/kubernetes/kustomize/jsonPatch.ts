import type { JsonMap } from "./json";
import { asList, asMap, cloneJson, isMap, ownValue } from "./json";

export class PatchError extends Error {}

const parsePointer = (pointer: unknown): string[] => {
  if (typeof pointer !== "string" || !pointer.startsWith("/")) {
    throw new PatchError(`"${String(pointer)}" is not a JSON pointer`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
};

interface Slot {
  readonly parent: JsonMap | unknown[];
  readonly key: string;
}

const slotAt = (root: JsonMap, pointer: unknown): Slot => {
  const parts = parsePointer(pointer);
  const key = parts.pop()!;
  let node: unknown = root;
  for (const part of parts) {
    node = Array.isArray(node)
      ? (node as unknown[])[Number(part)]
      : ownValue(asMap(node), part);
  }
  if ((!Array.isArray(node) && !isMap(node)) || key === "__proto__") {
    throw new PatchError(`path ${String(pointer)} does not exist`);
  }
  return { parent: node, key };
};

const read = ({ parent, key }: Slot): unknown =>
  Array.isArray(parent) ? parent[Number(key)] : ownValue(parent, key);

const add = ({ parent, key }: Slot, value: unknown): void => {
  if (!Array.isArray(parent)) parent[key] = value;
  else if (key === "-") parent.push(value);
  else parent.splice(Number(key), 0, value);
};

const remove = (slot: Slot, pointer: unknown): unknown => {
  const { parent, key } = slot;
  const value = read(slot);
  if (value === undefined) {
    throw new PatchError(`path ${String(pointer)} does not exist`);
  }
  if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[key];
  return value;
};

const applyOne = (root: JsonMap, operation: JsonMap): void => {
  const { op, path, from } = operation;
  const value = cloneJson(operation.value);
  switch (op) {
    case "add": {
      add(slotAt(root, path), value);
      break;
    }
    case "replace": {
      const slot = slotAt(root, path);
      remove(slot, path);
      add(slot, value);
      break;
    }
    case "remove": {
      remove(slotAt(root, path), path);
      break;
    }
    case "move": {
      const moved = remove(slotAt(root, from), from);
      add(slotAt(root, path), moved);
      break;
    }
    case "copy": {
      add(slotAt(root, path), cloneJson(read(slotAt(root, from))));
      break;
    }
    case "test": {
      const actual = JSON.stringify(read(slotAt(root, path)));
      if (actual !== JSON.stringify(value)) {
        throw new PatchError(`test of ${String(path)} failed`);
      }
      break;
    }
    default: {
      throw new PatchError(`unknown operation "${String(op)}"`);
    }
  }
};

/**
 * JSON Patch (RFC 6902). Returns the patched copy.
 * @throws {PatchError} when an operation does not fit the document.
 */
export const applyJsonPatch = (target: JsonMap, patch: unknown): JsonMap => {
  const result = cloneJson(target);
  for (const operation of asList(patch)) applyOne(result, asMap(operation));
  return result;
};
