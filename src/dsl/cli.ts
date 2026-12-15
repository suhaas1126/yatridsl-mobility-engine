import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileMobilityDsl } from "./compiler.ts";

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, "../..");
const specPath = resolve(rootDir, "spec/mobility.dsl.yaml");
const outDir = resolve(rootDir, "src/generated");

const yamlSource = readFileSync(specPath, "utf8");
const compiled = compileMobilityDsl(yamlSource);

if (!compiled.ok) {
  console.error(`[YatriDSL] ${compiled.error.stage} ERROR: ${compiled.error.message}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, "domain.ts"), compiled.value.domainTs, "utf8");
writeFileSync(resolve(outDir, "schema.sql"), compiled.value.schemaSql, "utf8");
writeFileSync(resolve(outDir, "routes.ts"), compiled.value.routesTs, "utf8");

console.log(
  `[YatriDSL] Compiled ${compiled.value.ast.entities.length} entities, ${compiled.value.ast.enums.size} enums, ${compiled.value.ast.endpoints.length} endpoints`,
);
console.log(
  `[YatriDSL] Spec lines: ${compiled.value.specLines} -> Generated LOC: ${compiled.value.generatedLines} (${compiled.value.boilerplateReductionPct}% boilerplate eliminated)`,
);
