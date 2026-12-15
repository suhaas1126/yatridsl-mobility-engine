import { err, ok, type Result } from "../fp/result.ts";
import { parseYaml, type YamlValue } from "./yamlParser.ts";

export interface DslFieldSpec {
  readonly name: string;
  readonly dslType: string;
  readonly tsType: string;
  readonly sqlType: string;
  readonly required: boolean;
  readonly isPrimaryKey: boolean;
  readonly isUnique: boolean;
  readonly foreignKey: string | null;
}

export interface DslEntitySpec {
  readonly name: string;
  readonly table: string;
  readonly indexes: readonly { readonly name: string; readonly columns: readonly string[] }[];
  readonly fields: readonly DslFieldSpec[];
}

export interface DslEndpointSpec {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly requestType: string | null;
  readonly responseType: string;
  readonly cacheTtlSec: number | null;
  readonly cacheReadAsideTtlSec: number | null;
  readonly idempotent: boolean;
  readonly cacheWriteThrough: boolean;
}

export interface MobilityDslAst {
  readonly serviceName: string;
  readonly version: string;
  readonly protocol: string;
  readonly defaultCity: string;
  readonly enums: ReadonlyMap<string, readonly string[]>;
  readonly entities: readonly DslEntitySpec[];
  readonly endpoints: readonly DslEndpointSpec[];
}

export interface CompiledDslOutput {
  readonly ast: MobilityDslAst;
  readonly domainTs: string;
  readonly schemaSql: string;
  readonly routesTs: string;
  readonly specLines: number;
  readonly generatedLines: number;
  readonly boilerplateReductionPct: number;
}

export interface DslCompileError {
  readonly stage: "PARSE" | "VALIDATE";
  readonly message: string;
}

const isRecord = (v: YamlValue | undefined): v is { readonly [k: string]: YamlValue } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseFieldType = (
  fieldName: string,
  rawType: string,
  enumNames: ReadonlySet<string>,
): Result<DslFieldSpec, DslCompileError> => {
  const match = /^([A-Za-z0-9_]+)([!?])(.*)$/.exec(rawType.trim());
  const baseType = match ? (match[1] ?? rawType) : rawType.trim();
  const marker = match ? (match[2] ?? "!") : "!";
  const modifiers = match ? (match[3] ?? "") : "";

  const required = marker === "!";
  const isPrimaryKey = modifiers.includes("pk");
  const isUnique = modifiers.includes("unique");
  const fkMatch = /fk\(([^)]+)\)/.exec(modifiers);
  const foreignKey = fkMatch ? (fkMatch[1] ?? null) : null;

  let tsType: string;
  let sqlType: string;

  if (enumNames.has(baseType)) {
    tsType = baseType;
    sqlType = "TEXT";
  } else {
    switch (baseType) {
      case "uuid":
      case "string":
      case "timestamp":
        tsType = "string";
        sqlType = "TEXT";
        break;
      case "int":
      case "float":
        tsType = "number";
        sqlType = baseType === "int" ? "INTEGER" : "REAL";
        break;
      case "boolean":
        tsType = "boolean";
        sqlType = "INTEGER";
        break;
      default:
        return err({
          stage: "VALIDATE",
          message: `Unknown DSL type '${baseType}' on field '${fieldName}'`,
        });
    }
  }

  return ok({
    name: fieldName,
    dslType: baseType,
    tsType: required ? tsType : `${tsType} | null`,
    sqlType,
    required,
    isPrimaryKey,
    isUnique,
    foreignKey,
  });
};

export const parseMobilityDsl = (yamlSource: string): Result<MobilityDslAst, DslCompileError> => {
  const yamlRes = parseYaml(yamlSource);
  if (!yamlRes.ok) {
    return err({ stage: "PARSE", message: `Line ${yamlRes.error.line}: ${yamlRes.error.message}` });
  }
  const root = yamlRes.value;
  if (!isRecord(root)) {
    return err({ stage: "VALIDATE", message: "DSL root must be a YAML mapping" });
  }

  const serviceObj = root["service"];
  if (!isRecord(serviceObj)) {
    return err({ stage: "VALIDATE", message: "Missing 'service' section" });
  }

  const enumsMap = new Map<string, readonly string[]>();
  const enumsRaw = root["enums"];
  if (isRecord(enumsRaw)) {
    for (const [enumName, vals] of Object.entries(enumsRaw)) {
      if (!Array.isArray(vals) || vals.some((x) => typeof x !== "string")) {
        return err({ stage: "VALIDATE", message: `Enum '${enumName}' must be a string list` });
      }
      enumsMap.set(enumName, vals as readonly string[]);
    }
  }

  const enumNames = new Set(enumsMap.keys());
  const entitiesRaw = root["entities"];
  if (!isRecord(entitiesRaw)) {
    return err({ stage: "VALIDATE", message: "Missing 'entities' section" });
  }

  const entities: DslEntitySpec[] = [];
  for (const [entityName, entityVal] of Object.entries(entitiesRaw)) {
    if (!isRecord(entityVal) || !isRecord(entityVal["fields"])) {
      return err({ stage: "VALIDATE", message: `Entity '${entityName}' requires table and fields` });
    }
    const table = String(entityVal["table"] ?? entityName.toLowerCase());
    const indexes: { name: string; columns: string[] }[] = [];
    if (Array.isArray(entityVal["indexes"])) {
      for (const idxExpr of entityVal["indexes"]) {
        if (typeof idxExpr !== "string") continue;
        const m = /^([A-Za-z0-9_]+)\(([^)]+)\)$/.exec(idxExpr.trim());
        if (m) {
          indexes.push({
            name: m[1] ?? idxExpr,
            columns: (m[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
          });
        }
      }
    }

    const fields: DslFieldSpec[] = [];
    for (const [fieldName, fieldTypeVal] of Object.entries(entityVal["fields"])) {
      if (typeof fieldTypeVal !== "string") {
        return err({ stage: "VALIDATE", message: `Field '${entityName}.${fieldName}' must be a type string` });
      }
      const parsedField = parseFieldType(fieldName, fieldTypeVal, enumNames);
      if (!parsedField.ok) return parsedField;
      fields.push(parsedField.value);
    }
    entities.push({ name: entityName, table, indexes, fields });
  }

  const endpoints: DslEndpointSpec[] = [];
  const endpointsRaw = root["endpoints"];
  if (isRecord(endpointsRaw)) {
    for (const [epName, epVal] of Object.entries(endpointsRaw)) {
      if (!isRecord(epVal)) continue;
      endpoints.push({
        name: epName,
        method: String(epVal["method"] ?? "GET").toUpperCase(),
        path: String(epVal["path"] ?? "/"),
        requestType: typeof epVal["request"] === "string" ? epVal["request"] : null,
        responseType: String(epVal["response"] ?? "unknown"),
        cacheTtlSec: typeof epVal["cacheTtlSec"] === "number" ? epVal["cacheTtlSec"] : null,
        cacheReadAsideTtlSec:
          typeof epVal["cacheReadAsideTtlSec"] === "number" ? epVal["cacheReadAsideTtlSec"] : null,
        idempotent: epVal["idempotent"] === true,
        cacheWriteThrough: epVal["cacheWriteThrough"] === true,
      });
    }
  }

  return ok({
    serviceName: String(serviceObj["name"] ?? "yatridsl-service"),
    version: String(serviceObj["version"] ?? "1.0.0"),
    protocol: String(serviceObj["protocol"] ?? "beckn-ondc-1.1"),
    defaultCity: String(serviceObj["defaultCity"] ?? "bengaluru"),
    enums: enumsMap,
    entities,
    endpoints,
  });
};

const emitDomainTs = (ast: MobilityDslAst): string => {
  const lines: string[] = [
    "// AUTO-GENERATED BY YatriDSL Compiler — DO NOT EDIT MANUALLY",
    `// Service: ${ast.serviceName} v${ast.version} (${ast.protocol})`,
    'import { err, ok, type Result } from "../fp/result.ts";',
    "",
  ];

  for (const [enumName, values] of ast.enums.entries()) {
    const union = values.map((v) => `"${v}"`).join(" | ");
    lines.push(`export type ${enumName} = ${union};`);
    lines.push(`export const ${enumName}Values: readonly ${enumName}[] = [${values.map((v) => `"${v}"`).join(", ")}] as const;`);
    lines.push(`export const is${enumName} = (val: unknown): val is ${enumName} => typeof val === "string" && (${enumName}Values as readonly string[]).includes(val);`);
    lines.push("");
  }

  for (const entity of ast.entities) {
    lines.push(`export interface ${entity.name}Model {`);
    for (const field of entity.fields) {
      lines.push(`  readonly ${field.name}: ${field.tsType};`);
    }
    lines.push("}");
    lines.push("");

    lines.push(`export const validate${entity.name}Record = (raw: Record<string, unknown>): Result<${entity.name}Model, { readonly field: string; readonly message: string }> => {`);
    for (const field of entity.fields) {
      if (field.required) {
        lines.push(`  if (raw["${field.name}"] === undefined || raw["${field.name}"] === null) {`);
        lines.push(`    return err({ field: "${field.name}", message: "${entity.name}.${field.name} is required" });`);
        lines.push("  }");
      }
      if (ast.enums.has(field.dslType)) {
        const guard = field.required
          ? `!is${field.dslType}(raw["${field.name}"])`
          : `raw["${field.name}"] !== null && raw["${field.name}"] !== undefined && !is${field.dslType}(raw["${field.name}"])`;
        lines.push(`  if (${guard}) {`);
        lines.push(`    return err({ field: "${field.name}", message: "Invalid enum value for ${field.dslType}" });`);
        lines.push("  }");
      }
    }
    lines.push(`  return ok(raw as unknown as ${entity.name}Model);`);
    lines.push("};");
    lines.push("");
  }

  return lines.join("\n");
};

const emitSchemaSql = (ast: MobilityDslAst): string => {
  const lines: string[] = [
    "-- AUTO-GENERATED BY YatriDSL Compiler — PostgreSQL & SQLite Compatible DDL",
    `-- Protocol: ${ast.protocol}`,
    "",
  ];

  for (const entity of ast.entities) {
    lines.push(`CREATE TABLE IF NOT EXISTS ${entity.table} (`);
    const colLines: string[] = [];
    for (const field of entity.fields) {
      const parts: string[] = [`  ${field.name} ${field.sqlType}`];
      if (field.isPrimaryKey) parts.push("PRIMARY KEY");
      if (field.required && !field.isPrimaryKey) parts.push("NOT NULL");
      if (field.isUnique) parts.push("UNIQUE");
      if (field.foreignKey) {
        const [refTable, refCol] = field.foreignKey.split(".");
        parts.push(`REFERENCES ${refTable}(${refCol ?? "id"})`);
      }
      colLines.push(parts.join(" "));
    }
    lines.push(colLines.join(",\n"));
    lines.push(");");
    for (const idx of entity.indexes) {
      lines.push(`CREATE INDEX IF NOT EXISTS ${idx.name} ON ${entity.table} (${idx.columns.join(", ")});`);
    }
    lines.push("");
  }

  return lines.join("\n");
};

const emitRoutesTs = (ast: MobilityDslAst): string => {
  const lines: string[] = [
    "// AUTO-GENERATED BY YatriDSL Compiler — Typed Route & Cache Contract",
    "",
    "export interface DslRouteMeta {",
    "  readonly name: string;",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly requestType: string | null;",
    "  readonly responseType: string;",
    "  readonly cacheTtlSec: number | null;",
    "  readonly cacheReadAsideTtlSec: number | null;",
    "  readonly idempotent: boolean;",
    "  readonly cacheWriteThrough: boolean;",
    "}",
    "",
    "export const GENERATED_ROUTES: readonly DslRouteMeta[] = [",
  ];

  for (const ep of ast.endpoints) {
    lines.push("  {");
    lines.push(`    name: ${JSON.stringify(ep.name)},`);
    lines.push(`    method: ${JSON.stringify(ep.method)},`);
    lines.push(`    path: ${JSON.stringify(ep.path)},`);
    lines.push(`    requestType: ${JSON.stringify(ep.requestType)},`);
    lines.push(`    responseType: ${JSON.stringify(ep.responseType)},`);
    lines.push(`    cacheTtlSec: ${JSON.stringify(ep.cacheTtlSec)},`);
    lines.push(`    cacheReadAsideTtlSec: ${JSON.stringify(ep.cacheReadAsideTtlSec)},`);
    lines.push(`    idempotent: ${ep.idempotent},`);
    lines.push(`    cacheWriteThrough: ${ep.cacheWriteThrough},`);
    lines.push("  },");
  }

  lines.push("] as const;");
  lines.push("");
  lines.push("export const SERVICE_META = {");
  lines.push(`  name: ${JSON.stringify(ast.serviceName)},`);
  lines.push(`  version: ${JSON.stringify(ast.version)},`);
  lines.push(`  protocol: ${JSON.stringify(ast.protocol)},`);
  lines.push(`  defaultCity: ${JSON.stringify(ast.defaultCity)},`);
  lines.push("} as const;");
  lines.push("");

  return lines.join("\n");
};

export const compileMobilityDsl = (yamlSource: string): Result<CompiledDslOutput, DslCompileError> => {
  const astRes = parseMobilityDsl(yamlSource);
  if (!astRes.ok) return astRes;
  const ast = astRes.value;

  const domainTs = emitDomainTs(ast);
  const schemaSql = emitSchemaSql(ast);
  const routesTs = emitRoutesTs(ast);

  const specLines = yamlSource.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith("#")).length;
  const generatedLines =
    domainTs.split("\n").length +
    schemaSql.split("\n").length +
    routesTs.split("\n").length;

  const boilerplateReductionPct =
    generatedLines > 0 ? Math.round(((generatedLines - specLines) / generatedLines) * 1000) / 10 : 0;

  return ok({
    ast,
    domainTs,
    schemaSql,
    routesTs,
    specLines,
    generatedLines,
    boilerplateReductionPct,
  });
};
