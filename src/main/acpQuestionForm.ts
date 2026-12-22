// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ACP form elicitation ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ACPQuestionForm.swift
// It translates JSON schemas into the shared question model and translates
// the collected labels/free text back into the schema's wire values.

import type { CodexQuestion, CodexQuestionChoice } from "../shared/types";

type JsonObject = Record<string, unknown>;

interface RawField {
  key: string;
  title?: string;
  description?: string;
  choices: CodexQuestionChoice[];
  multiple: boolean;
  isSecret: boolean;
}

export interface AcpQuestionForm {
  questions: CodexQuestion[];
  required: ReadonlySet<string>;
  wireValues: Readonly<Record<string, Readonly<Record<string, string>>>>;
  otherFieldKeys: Readonly<Record<string, string>>;
}

function object(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}
function array(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}
function string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function trimmed(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

/**
 * Strict translation of ACPQuestionForm.init?. Any malformed schema shape
 * rejects the whole form; the caller must fall back to the protocol's
 * non-form handling rather than show a partial question.
 */
export function parseAcpQuestionForm(params: unknown): AcpQuestionForm | null {
  const root = object(params);
  if (!root) return null;
  const mode = string(root.mode);
  if (mode !== null && mode !== "form") return null;
  const schema = object(root.requestedSchema);
  if (!schema || string(schema.type) !== "object") return null;
  const properties = object(schema.properties);
  if (!properties || Object.keys(properties).length === 0) return null;
  const required = new Set(
    (array(schema.required) ?? []).map(string).filter((v): v is string => v !== null),
  );
  for (const key of required) if (!(key in properties)) return null;

  const rawFields: RawField[] = [];
  const mappings: Record<string, Record<string, string>> = {};
  for (const key of Object.keys(properties).sort((a, b) => a.localeCompare(b))) {
    const field = object(properties[key]);
    if (!field) return null;
    const type = string(field.type);
    if (type !== "string" && type !== "array") return null;
    const multiple = type === "array";
    const choicesSchema = multiple ? (object(field.items) ?? {}) : field;
    const variants = array(choicesSchema.oneOf) ?? array(choicesSchema.anyOf);
    const choices: CodexQuestionChoice[] = [];
    const wireMap: Record<string, string> = {};
    if (variants) {
      for (const variantValue of variants) {
        const variant = object(variantValue);
        if (!variant) return null;
        const value = string(variant.const);
        if (value === null) return null;
        const label = trimmed(string(variant.title)) ?? value;
        if (wireMap[label] !== undefined) return null;
        wireMap[label] = value;
        const detail = trimmed(string(variant.description));
        choices.push(detail === undefined ? { label } : { label, detail });
      }
    } else {
      const values = array(choicesSchema.enum) ?? [];
      if (!values.every((value) => string(value) !== null)) return null;
      const names = array(choicesSchema.enumNames) ?? [];
      for (const [index, raw] of values.entries()) {
        const value = string(raw)!;
        const label = trimmed(index < names.length ? string(names[index]) : null) ?? value;
        if (wireMap[label] !== undefined) return null;
        wireMap[label] = value;
        choices.push({ label });
      }
    }
    if (multiple && choices.length === 0) return null;
    if (Object.keys(wireMap).length > 0) mappings[key] = wireMap;
    const title = trimmed(string(field.title));
    const description = trimmed(string(field.description));
    rawFields.push({
      key,
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      choices,
      multiple,
      isSecret: string(field.format) === "password",
    });
  }

  const rawByKey = new Map(rawFields.map((field) => [field.key, field]));
  const otherKeys: Record<string, string> = {};
  const absorbedKeys = new Set<string>();
  for (const base of rawFields) {
    if (base.choices.length === 0 || required.has(base.key)) continue;
    const companionKey = `${base.key}_other`;
    const companion = rawByKey.get(companionKey);
    if (
      !companion ||
      companion.multiple ||
      companion.choices.length > 0 ||
      companion.isSecret ||
      required.has(companion.key)
    )
      continue;
    otherKeys[base.key] = companion.key;
    absorbedKeys.add(companion.key);
  }
  const primaryFields = rawFields.filter((field) => !absorbedKeys.has(field.key));

  const rawMessage = trimmed(string(root.message));
  const envelopeMessage =
    rawMessage && !/^the agent has (?:a|\d+) questions?\.?$/i.test(rawMessage)
      ? rawMessage
      : undefined;
  const envelopeLines =
    envelopeMessage
      ?.split("\n")
      .map((line) => trimmed(line))
      .filter((line): line is string => line !== undefined) ?? [];

  const questions: CodexQuestion[] = [];
  for (const [index, field] of primaryFields.entries()) {
    let perFieldMessage: string | undefined;
    if (envelopeMessage) {
      if (primaryFields.length === 1) perFieldMessage = envelopeMessage;
      else if (envelopeLines.length === primaryFields.length) perFieldMessage = envelopeLines[index];
    }

    const title = field.title;
    const description = field.description;
    let header: string;
    let prompt: string;
    if (description) {
      header = title !== description ? (title ?? "") : "";
      prompt = description;
    } else if (title) {
      if (perFieldMessage && perFieldMessage !== title) {
        header = title;
        prompt = perFieldMessage;
      } else {
        header = "";
        prompt = title;
      }
    } else if (perFieldMessage) {
      header = "";
      prompt = perFieldMessage;
    } else if (envelopeMessage) {
      header = primaryFields.length > 1 ? field.key : "";
      prompt = envelopeMessage;
    } else {
      header = "";
      prompt = field.key;
    }

    questions.push({
      id: field.key,
      header,
      prompt,
      choices: field.choices,
      allowsMultiple: field.multiple,
      allowsOther: field.choices.length === 0 || otherKeys[field.key] !== undefined,
      isSecret: field.isSecret,
    });
  }

  return { questions, required, wireValues: mappings, otherFieldKeys: otherKeys };
}

/** ACPQuestionForm.response(answers:written:) — null exactly where the
 *  collected answer cannot honor the schema or a required field is empty. */
export function acpQuestionFormResponse(
  form: AcpQuestionForm,
  answers: Record<string, string[]>,
  written: Record<string, string> = {},
): { action: "accept"; content: Record<string, unknown> } | null {
  const content: Record<string, unknown> = {};
  for (const question of form.questions) {
    const values = [...(answers[question.id] ?? [])];
    const explicitOther = trimmed(written[question.id]);
    if (values.length === 0 && explicitOther === undefined) {
      if (form.required.has(question.id)) return null;
      continue;
    }
    if (question.choices.length === 0) {
      const textValues =
        values.length > 0 ? values : explicitOther !== undefined ? [explicitOther] : [];
      if (!question.allowsMultiple && textValues.length !== 1) return null;
      content[question.id] = question.allowsMultiple ? textValues : textValues[0];
      continue;
    }

    const map = form.wireValues[question.id] ?? {};
    const otherKey = form.otherFieldKeys[question.id];
    let pickedWire: string[];
    let otherText: string | undefined;
    if (explicitOther !== undefined) {
      if (otherKey === undefined) return null;
      if (values[values.length - 1] === explicitOther) values.pop();
      if (!question.allowsMultiple && values.length > 1) return null;
      if (!values.every((value) => map[value] !== undefined)) return null;
      pickedWire = values.map((value) => map[value]!);
      otherText = explicitOther;
    } else if (question.allowsMultiple) {
      const prefix = values.slice(0, -1);
      const last = values[values.length - 1];
      if (!prefix.every((value) => map[value] !== undefined) || last === undefined) return null;
      const lastWire = map[last];
      if (lastWire !== undefined && !prefix.includes(last)) {
        pickedWire = [...prefix.map((value) => map[value]!), lastWire];
        otherText = undefined;
      } else if (otherKey !== undefined) {
        pickedWire = prefix.map((value) => map[value]!);
        otherText = last;
      } else {
        return null;
      }
    } else {
      if (values.length === 1) {
        const wire = map[values[0]!];
        if (wire !== undefined) {
          pickedWire = [wire];
          otherText = undefined;
        } else if (otherKey !== undefined) {
          pickedWire = [];
          otherText = values[0];
        } else {
          return null;
        }
      } else if (values.length === 2 && otherKey !== undefined && map[values[0]!] !== undefined) {
        pickedWire = [map[values[0]!]!];
        otherText = values[1];
      } else {
        return null;
      }
    }
    if (pickedWire.length > 0) {
      content[question.id] = question.allowsMultiple ? pickedWire : pickedWire[0];
    } else if (form.required.has(question.id)) {
      return null;
    }
    if (otherKey !== undefined && otherText !== undefined && otherText.length > 0) {
      content[otherKey] = otherText;
    }
  }
  return { action: "accept", content };
}
