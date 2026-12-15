import { err, ok, type Result } from "../fp/result.ts";

export type YamlScalar = string | number | boolean | null;
export type YamlValue = YamlScalar | readonly YamlValue[] | { readonly [key: string]: YamlValue };

export interface YamlParseError {
  readonly line: number;
  readonly message: string;
}

interface RawLine {
  readonly lineNumber: number;
  readonly indent: number;
  readonly text: string;
}

const stripInlineComment = (raw: string): string => {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || raw[i - 1] === " ")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
};

const parseScalar = (raw: string): YamlScalar => {
  const trimmed = raw.trim();
  if (trimmed === "null" || trimmed === "~" || trimmed === "") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);
  return trimmed;
};

const tokenizeLines = (source: string): Result<readonly RawLine[], YamlParseError> => {
  const lines = source.split(/\r?\n/);
  const result: RawLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const original = lines[i] ?? "";
    const cleaned = stripInlineComment(original);
    if (cleaned.trim().length === 0) continue;
    const indentMatch = /^( *)/.exec(cleaned);
    const indent = indentMatch ? (indentMatch[1]?.length ?? 0) : 0;
    if (cleaned.slice(0, indent).includes("\t")) {
      return err({ line: i + 1, message: "Tabs are not allowed in YAML indentation" });
    }
    result.push({
      lineNumber: i + 1,
      indent,
      text: cleaned.slice(indent),
    });
  }
  return ok(result);
};

const parseBlock = (
  lines: readonly RawLine[],
  startIdx: number,
  expectedIndent: number,
): Result<{ readonly value: YamlValue; readonly nextIdx: number }, YamlParseError> => {
  const first = lines[startIdx];
  if (!first) return ok({ value: {}, nextIdx: startIdx });

  if (first.text.startsWith("- ") || first.text === "-") {
    const items: YamlValue[] = [];
    let idx = startIdx;
    while (idx < lines.length) {
      const current = lines[idx];
      if (!current || current.indent < expectedIndent) break;
      if (current.indent > expectedIndent) {
        return err({ line: current.lineNumber, message: "Unexpected indentation inside sequence" });
      }
      if (!current.text.startsWith("- ") && current.text !== "-") break;

      const rest = current.text === "-" ? "" : current.text.slice(2).trim();
      if (rest.length === 0) {
        const nextLine = lines[idx + 1];
        if (nextLine && nextLine.indent > expectedIndent) {
          const nested = parseBlock(lines, idx + 1, nextLine.indent);
          if (!nested.ok) return nested;
          items.push(nested.value.value);
          idx = nested.value.nextIdx;
        } else {
          items.push(null);
          idx++;
        }
      } else if (rest.includes(": ") || rest.endsWith(":")) {
        const synthetic: RawLine = {
          lineNumber: current.lineNumber,
          indent: expectedIndent + 2,
          text: rest,
        };
        const subLines = [...lines.slice(0, idx), synthetic, ...lines.slice(idx + 1)];
        const nested = parseBlock(subLines, idx, expectedIndent + 2);
        if (!nested.ok) return nested;
        items.push(nested.value.value);
        idx = nested.value.nextIdx;
      } else {
        items.push(parseScalar(rest));
        idx++;
      }
    }
    return ok({ value: items, nextIdx: idx });
  }

  const record: Record<string, YamlValue> = {};
  let idx = startIdx;
  while (idx < lines.length) {
    const current = lines[idx];
    if (!current || current.indent < expectedIndent) break;
    if (current.indent > expectedIndent) {
      return err({ line: current.lineNumber, message: `Unexpected indent at '${current.text}'` });
    }
    if (current.text.startsWith("- ")) break;

    const colonIdx = current.text.indexOf(":");
    if (colonIdx === -1) {
      return err({ line: current.lineNumber, message: `Expected 'key: value' at '${current.text}'` });
    }

    const key = current.text.slice(0, colonIdx).trim();
    const afterColon = current.text.slice(colonIdx + 1).trim();

    if (afterColon.length > 0) {
      record[key] = parseScalar(afterColon);
      idx++;
    } else {
      const nextLine = lines[idx + 1];
      if (nextLine && nextLine.indent > expectedIndent) {
        const nested = parseBlock(lines, idx + 1, nextLine.indent);
        if (!nested.ok) return nested;
        record[key] = nested.value.value;
        idx = nested.value.nextIdx;
      } else {
        record[key] = {};
        idx++;
      }
    }
  }

  return ok({ value: record, nextIdx: idx });
};

export const parseYaml = (source: string): Result<YamlValue, YamlParseError> => {
  const tokensRes = tokenizeLines(source);
  if (!tokensRes.ok) return tokensRes;
  if (tokensRes.value.length === 0) return ok({});
  const firstIndent = tokensRes.value[0]?.indent ?? 0;
  const parsed = parseBlock(tokensRes.value, 0, firstIndent);
  if (!parsed.ok) return parsed;
  return ok(parsed.value.value);
};
