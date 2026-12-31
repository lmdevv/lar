import { Match, Predicate } from "effect";
import type { JsonSchema } from "effect";

import type { Wire, WireField } from "./check.ts";
import type { JsonSchemaDocument } from "./media.ts";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

const key = (name: string): string => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

const literalSource = (value: string | number | boolean | bigint): string =>
  Predicate.isBigInt(value) ? `${value}n` : Object.is(value, -0) ? "-0" : JSON.stringify(value);

/** The fields of an object validator as source, such as `{ name: v.string() }`. */
export const fieldsSource = (fields: ReadonlyArray<WireField>): string =>
  `{ ${fields
    .map(
      (field) =>
        `${key(field.name)}: ${field.optional ? `v.optional(${wireSource(field.wire)})` : wireSource(field.wire)}`,
    )
    .join(", ")} }`;

/** A value's Convex validator as source, such as `v.array(v.string())`. */
export const wireSource = (wire: Wire): string =>
  Match.value(wire).pipe(
    Match.discriminatorsExhaustive("kind")({
      string: () => "v.string()",
      float64: () => "v.number()",
      int64: () => "v.int64()",
      boolean: () => "v.boolean()",
      null: () => "v.null()",
      bytes: () => "v.bytes()",
      id: (id) => `v.id(${JSON.stringify(id.table)})`,
      literal: (literal) => `v.literal(${literalSource(literal.value)})`,
      array: (array) => `v.array(${wireSource(array.element)})`,
      record: (record) => `v.record(${wireSource(record.key)}, ${wireSource(record.value)})`,
      union: (union) => `v.union(${union.members.map(wireSource).join(", ")})`,
      object: (object) => `v.object(${fieldsSource(object.fields)})`,
    }),
  );

/**
 * The fields of an object as an Effect Schema struct, such as `Schema.Struct({ name:
 * Schema.String })`. An optional field is an absent key, as Convex drops `undefined`.
 */
export const fieldsSchema = (fields: ReadonlyArray<WireField>): string =>
  `Schema.Struct({ ${fields
    .map(
      (field) =>
        `${key(field.name)}: ${field.optional ? `Schema.optionalKey(${wireSchema(field.wire)})` : wireSchema(field.wire)}`,
    )
    .join(", ")} })`;

/**
 * A value's Effect Schema as source, whose encoded side is the value Convex sends, such as
 * `Schema.Array(Schema.String)`. An ID is a string branded with its table, `Id<users>`, so an ID
 * from one result type-checks only where the same table's ID is expected.
 */
export const wireSchema = (wire: Wire): string =>
  Match.value(wire).pipe(
    Match.discriminatorsExhaustive("kind")({
      string: () => "Schema.String",
      float64: () => "Schema.Finite",
      int64: () => "Schema.BigInt",
      boolean: () => "Schema.Boolean",
      null: () => "Schema.Null",
      bytes: () => "Schema.instanceOf(ArrayBuffer)",
      id: (id) => `Schema.String.pipe(Schema.brand(${JSON.stringify(`Id<${id.table}>`)}))`,
      literal: (literal) => `Schema.Literal(${literalSource(literal.value)})`,
      array: (array) => `Schema.Array(${wireSchema(array.element)})`,
      record: (record) => `Schema.Record(${wireSchema(record.key)}, ${wireSchema(record.value)})`,
      union: (union) => `Schema.Union([${union.members.map(wireSchema).join(", ")}])`,
      object: (object) => fieldsSchema(object.fields),
    }),
  );

const renderFieldsType = (fields: ReadonlyArray<WireField>, readonly: boolean): string =>
  fields.length === 0
    ? "{}"
    : `{ ${fields
        .map(
          (field) =>
            `${readonly ? "readonly " : ""}${key(field.name)}${field.optional ? "?" : ""}: ${renderWireType(field.wire, readonly)}`,
        )
        .join("; ")} }`;

const renderWireType = (wire: Wire, readonly: boolean): string =>
  Match.value(wire).pipe(
    Match.discriminatorsExhaustive("kind")({
      string: () => "string",
      float64: () => "number",
      int64: () => "bigint",
      boolean: () => "boolean",
      null: () => "null",
      bytes: () => "ArrayBuffer",
      id: (id) => `Id<${JSON.stringify(id.table)}>`,
      literal: (literal) => literalSource(literal.value),
      array: (array) =>
        `${readonly ? "ReadonlyArray" : "Array"}<${renderWireType(array.element, readonly)}>`,
      record: (record) => {
        const rendered = `Record<${renderWireType(record.key, readonly)}, ${renderWireType(record.value, readonly)}>`;

        return readonly ? `Readonly<${rendered}>` : rendered;
      },
      union: (union) => union.members.map((member) => renderWireType(member, readonly)).join(" | "),
      object: (object) => renderFieldsType(object.fields, readonly),
    }),
  );

/** The fields of an object as a TypeScript type, such as `{ name: string; year?: number }`. */
export const fieldsType = (fields: ReadonlyArray<WireField>): string =>
  renderFieldsType(fields, false);

/** A value as a TypeScript type, such as `Array<string>`, for references people and agents read. */
export const wireType = (wire: Wire): string => renderWireType(wire, false);

/**
 * The fields of an object as the readonly TypeScript type Effect Schema decodes, such as
 * `{ readonly name: string; readonly year?: number }`.
 */
export const sdkFieldsType = (fields: ReadonlyArray<WireField>): string =>
  renderFieldsType(fields, true);

/**
 * A value as the readonly TypeScript type Effect Schema decodes, such as `ReadonlyArray<string>`,
 * for explicit SDK method interfaces.
 */
export const sdkWireType = (wire: Wire): string => renderWireType(wire, true);

const isSchema = (value: unknown): value is JsonSchema.JsonSchema =>
  Predicate.isObject(value) && !Array.isArray(value);

/** The schemas a keyword such as `anyOf` lists in `schema`; none when it is absent. */
const schemasIn = (
  schema: JsonSchema.JsonSchema,
  keyword: "anyOf" | "oneOf" | "prefixItems",
): ReadonlyArray<JsonSchema.JsonSchema> => {
  const listed = schema[keyword];

  return Array.isArray(listed) ? listed.filter(isSchema) : [];
};

const union = (members: ReadonlyArray<string>): string => [...new Set(members)].join(" | ");

const DEFINITION = /^#\/\$defs\/(.+)$/u;

const SIMPLE_TYPES: ReadonlyMap<unknown, string> = new Map([
  ["string", "string"],
  ["number", "number"],
  ["integer", "number"],
  ["boolean", "boolean"],
  ["null", "null"],
]);

/**
 * A JSON Schema as a TypeScript type, such as `{ since?: number | null }`, for references people
 * and agents read: the media service's commands, which Effect Schema describes. A value of any JSON
 * shape is `Json`, and a reference to a definition is written out in place, or named where it
 * refers to itself.
 */
export const jsonSchemaType = (document: JsonSchemaDocument): string => {
  const typeOf = (schema: JsonSchema.JsonSchema, seen: ReadonlySet<string>): string => {
    const reference = Predicate.isString(schema["$ref"]) ? DEFINITION.exec(schema["$ref"]) : null;
    const name = reference?.[1];

    if (name !== undefined) {
      const definition = document.definitions[name];

      return definition === undefined || seen.has(name)
        ? name
        : typeOf(definition, new Set([...seen, name]));
    }

    if ("const" in schema) return JSON.stringify(schema["const"]);

    if (Array.isArray(schema["enum"])) {
      return union(schema["enum"].map((value) => JSON.stringify(value)));
    }

    const members = [...schemasIn(schema, "anyOf"), ...schemasIn(schema, "oneOf")];

    if (members.length > 0) return union(members.map((member) => typeOf(member, seen)));

    const types = Array.isArray(schema["type"]) ? schema["type"] : [schema["type"]];

    const named = types.flatMap((type): ReadonlyArray<string> => {
      if (type === "array") return [arrayType(schema, seen)];

      if (type === "object") return [objectType(schema, seen)];

      const simple = SIMPLE_TYPES.get(type);

      return simple === undefined ? [] : [simple];
    });

    return named.length === 0 ? "Json" : union(named);
  };

  const arrayType = (schema: JsonSchema.JsonSchema, seen: ReadonlySet<string>): string => {
    const tuple = schemasIn(schema, "prefixItems");

    if (tuple.length > 0) return `[${tuple.map((item) => typeOf(item, seen)).join(", ")}]`;

    return `Array<${isSchema(schema["items"]) ? typeOf(schema["items"], seen) : "Json"}>`;
  };

  const objectType = (schema: JsonSchema.JsonSchema, seen: ReadonlySet<string>): string => {
    const properties = isSchema(schema["properties"]) ? Object.entries(schema["properties"]) : [];
    const required = new Set(Array.isArray(schema["required"]) ? schema["required"] : []);

    if (properties.length > 0) {
      return `{ ${properties
        .map(
          ([field, value]) =>
            `${key(field)}${required.has(field) ? "" : "?"}: ${isSchema(value) ? typeOf(value, seen) : "Json"}`,
        )
        .join("; ")} }`;
    }

    return isSchema(schema["additionalProperties"])
      ? `Record<string, ${typeOf(schema["additionalProperties"], seen)}>`
      : "Record<string, Json>";
  };

  return typeOf(document.schema, new Set());
};
