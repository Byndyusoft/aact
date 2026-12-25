import type { Boundary, Element, Model, Relation } from "../../model";
import { isPerspectiveDetail } from "./perspectives";

/** Why a text is not written as it is. */
const REASON = {
  break: "`\\n` and a carriage return read as a line break",
  end: "it cannot end in a backslash",
  syntax: "alone, or first in its line, it is syntax",
  url: "not a url Structurizr accepts, left out",
  name: "empty, the identifier is written",
  property: "a property without a name or a value, left out",
  perspective: "a perspective without a description, `-` is written",
} as const;
type Reason = keyof typeof REASON;

export interface FittedModel {
  readonly model: Model;
  /** What has a text that is written differently, and why. */
  readonly changed: ReadonlyMap<string, readonly string[]>;
}

type Properties = Readonly<Record<string, string>>;
type Note = (reason: Reason) => void;

const SCHEME =
  /^\s*(?:url:)?(?:(https?|ftp|file):|mailto:[^#]|\{workspace(?::\d+)?\})/i;
const USER = /^[^/?#[\]\\]*@/;
const HOST = /^(?:\[[\da-f.]*:[\da-f:.]*(?:%\w+)?\]|[^\s/?#@:<>[\]^`{|}\\"]*)/i;
const PORT = /^(?::\d{0,9})?\s*(?:[/?#]|$)/;

/** Whether `java.net.URL` takes it: a scheme it knows, a valid host and
 *  port. The rest of the address may be anything. */
const isUrl = (url: string): boolean => {
  const scheme = SCHEME.exec(url);
  if (!scheme) return false;
  const rest = url.slice(scheme[0].length);
  if (!scheme[1] || !rest.startsWith("//")) return true;
  const authority = rest.slice(2).replace(USER, "");
  return PORT.test(authority.replace(HOST, ""));
};

/** The text as it reads back from between quotes. */
const fitText = (text: string, note: Note): string => {
  const broken = text
    .replaceAll(/\r\n?/g, "\n")
    .replaceAll(String.raw`\n`, "\n");
  if (broken !== text) note("break");
  if (!broken.endsWith("\\")) return broken;
  note("end");
  return `${broken} `;
};

/** Nothing but space, a `\n` included. */
const isBlank = (text: string): boolean =>
  text.replaceAll(String.raw`\n`, "").trim() === "";

/** `text`, or with a space where `syntax` says Structurizr takes it for one. */
const fitArgument = (text: string, syntax: RegExp, note: Note): string => {
  const fitted = fitText(text, note);
  if (!syntax.test(fitted)) return fitted;
  note("syntax");
  return `${fitted} `;
};

const fitLabel = (label: string, name: string, note: Note): string => {
  if (!isBlank(label)) return fitArgument(label, /^(?:->|=|\{)$/, note);
  note("name");
  return name;
};

const fitUrl = (url: string | undefined, note: Note): string | undefined => {
  if (!url || isUrl(url)) return url;
  note("url");
  return undefined;
};

const KEY_SYNTAX = /^(?:\}$|\/\*|!(?:include|plugin|script)$)/i;
/** `perspective "=" {` is an assignment. */
const NAME_SYNTAX = /^=$/;

/** The first word of a line of its own. */
const fitKey = (key: string, note: Note, syntax = KEY_SYNTAX): string => {
  const fitted = fitText(key, note);
  if (!syntax.test(fitted)) return fitted;
  note("syntax");
  return ` ${fitted}`;
};

/** Structurizr trims tags and groups, so one that needs a space at the end keeps it. */
const fitTags = (tags: readonly string[], note: Note): readonly string[] =>
  tags.map((tag) => fitText(`${tag} `, note).slice(0, -1));

const fitProperties = (
  properties: Properties | undefined,
  note: Note,
): Properties | undefined => {
  if (!properties) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (key === "group") {
      [out.group] = fitTags([value], note);
      continue;
    }
    if (isPerspectiveDetail(properties, key)) continue;
    const prefix = key.startsWith("perspective.") ? "perspective." : "";
    const name = key.slice(prefix.length);
    const isEmpty = isBlank(value);
    if (isBlank(name) || (isEmpty && prefix === "")) {
      note("property");
      continue;
    }
    if (isEmpty) note("perspective");
    if (prefix === "") {
      out[fitKey(name, note)] = fitText(value, note);
      continue;
    }
    const url = fitUrl(properties[`${key}.url`], note);
    // Only one with a url is written as a block.
    const syntax = url ? NAME_SYNTAX : KEY_SYNTAX;
    const fitted = `${prefix}${fitKey(name, note, syntax)}`;
    out[fitted] = isEmpty ? "-" : fitArgument(value, /^=$/, note);
    const details = `${key}.value`;
    if (details in properties)
      out[`${fitted}.value`] = fitText(properties[details], note);
    if (url) out[`${fitted}.url`] = url;
  }
  return out;
};

const fitRelation = (relation: Relation, note: Note): Relation => {
  // `{` as the last word of the line opens a block.
  const fit = (text: string | undefined): string | undefined =>
    text === undefined ? undefined : fitArgument(text, /^\{$/, note);
  return {
    ...relation,
    description: fit(relation.description),
    technology: fit(relation.technology),
    tags: fitTags(relation.tags, note),
    link: fitUrl(relation.link, note),
    properties: fitProperties(relation.properties, note),
  };
};

/**
 * The model with the nearest texts Structurizr reads as they are written.
 * Its DSL has no escape for a backslash and tells syntax from text by the
 * word alone, quoted or not.
 */
export const fitTexts = (model: Model): FittedModel => {
  const changed = new Map<string, Set<Reason>>();
  const noteFor =
    (subject: string): Note =>
    (reason) => {
      const reasons = changed.get(subject) ?? new Set();
      changed.set(subject, reasons.add(reason));
    };
  const fit = <T extends Element | Boundary>(item: T): T => {
    const note = noteFor(item.name);
    return {
      ...item,
      label: fitLabel(item.label, item.name, note),
      description: item.description && fitText(item.description, note),
      technology: item.technology && fitText(item.technology, note),
      tags: fitTags(item.tags, note),
      link: fitUrl(item.link, note),
      properties: fitProperties(item.properties, note),
      relations: item.relations?.map((r) =>
        fitRelation(r, noteFor(`${item.name} -> ${r.to}`)),
      ),
    };
  };
  const all = <T extends Element | Boundary>(
    items: Readonly<Record<string, T>>,
  ): Record<string, T> =>
    Object.assign(
      Object.create(null) as Record<string, T>,
      Object.fromEntries(Object.entries(items).map(([k, v]) => [k, fit(v)])),
    );
  const { workspace } = model;
  const note = noteFor("workspace");
  const fitted: Model = {
    ...model,
    elements: all(model.elements),
    boundaries: all(model.boundaries),
    ...(workspace
      ? {
          workspace: {
            ...workspace,
            name:
              workspace.name && !isBlank(workspace.name)
                ? fitLabel(workspace.name, "", note)
                : undefined,
            description:
              workspace.description && fitText(workspace.description, note),
          },
        }
      : {}),
  };
  return {
    model: changed.size > 0 ? fitted : model,
    changed: new Map(
      [...changed].map(([subject, reasons]) => [
        subject,
        [...reasons].map((reason) => REASON[reason]),
      ]),
    ),
  };
};
