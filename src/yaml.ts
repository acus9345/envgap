/** A scalar in a YAML document, with where each character came from. */
export interface YamlScalar {
  /** The mapping key this is the value of, unquoted. Undefined for list items and for keys. */
  key: string | undefined;
  /** Is this itself a key? */
  isKey: boolean;
  /** Keys of the mappings around it, outermost first, with undefined for each list. */
  path: readonly (string | undefined)[];
  /** The value with quotes, escapes and block indentation resolved. Line breaks stay `\n`. */
  text: string;
  /** For each character of `text`, its offset in the source. */
  offsets: number[];
}

type Path = YamlScalar["path"];
type Decoded = Pick<YamlScalar, "text" | "offsets"> & { end: number };

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029" };
/** Deeper flow nesting than this is junk, not a workflow. */
const MAX_DEPTH = 100;
const HEX_ESCAPES: Record<string, number> = { x: 2, u: 4, U: 8 };

/**
 * List the scalars of a YAML document, keys included, in source order. This covers the YAML that workflow files use (block and
 * flow collections, quoted, plain and block scalars, comments), not the whole spec. It never throws:
 * text it can't make sense of is returned as a plain scalar. Expects `\n` line breaks.
 */
export function yamlScalars(src: string): YamlScalar[] {
  const out: YamlScalar[] = [];
  const isSpace = (i: number): boolean => src[i] === " " || src[i] === "\t";
  const isBreak = (i: number): boolean => i >= src.length || src[i] === "\n";
  const isBlank = (i: number): boolean => isBreak(i) || isSpace(i);
  const isComment = (i: number): boolean => src[i] === "#" && (i === 0 || isBlank(i - 1));
  const lineEnd = (i: number): number => {
    const end = src.indexOf("\n", i);
    return end === -1 ? src.length : end;
  };
  const skipSpaces = (i: number): number => {
    while (isSpace(i)) i++;
    return i;
  };
  const emit = (key: string | undefined, path: Path, value: Decoded, isKey = false, to = out): void => {
    if (value.text !== "") to.push({ key, isKey, path, text: value.text, offsets: value.offsets });
  };

  /** Skip anchors (`&name`) and tags (`!tag`) in front of a value. */
  const skipProperties = (i: number): number => {
    while ((src[i] === "&" || src[i] === "!") && !isBreak(i)) {
      while (!isBlank(i)) i++;
      i = skipSpaces(i);
    }
    return i;
  };

  /** A quoted scalar starting at `i`, or undefined when the quote is never closed. */
  const quoted = (i: number): Decoded | undefined => {
    const quote = src[i];
    let text = "";
    const offsets: number[] = [];
    const push = (s: string, at: number): void => {
      for (let k = 0; k < s.length; k++) offsets.push(at);
      text += s;
    };
    for (let p = i + 1; p < src.length; p++) {
      const ch = src[p]!;
      if (ch === quote) {
        if (quote === '"' || src[p + 1] !== "'") return { text, offsets, end: p + 1 };
        push("'", p++);
      } else if (ch === "\\" && quote === '"') {
        const at = p++;
        const code = src[p] ?? "";
        const digits = HEX_ESCAPES[code];
        const hex = digits === undefined ? "" : src.slice(p + 1, p + 1 + digits);
        if (digits !== undefined && hex.length === digits && /^[0-9a-f]+$/i.test(hex) && parseInt(hex, 16) <= 0x10ffff) {
          push(String.fromCodePoint(parseInt(hex, 16)), at);
          p += digits;
        } else if (code === "\n") p = skipSpaces(p + 1) - 1;
        else push(ESCAPES[code] ?? code, at);
      } else push(ch, p);
    }
    return undefined;
  };

  /** Source text from `start` to `end`, without trailing white space. */
  const slice = (start: number, end: number): Decoded => {
    const text = src.slice(start, end).trimEnd();
    return { text, offsets: Array.from({ length: text.length }, (_, k) => start + k), end };
  };

  /** Where the plain text starting at `i` stops on its line: at a comment or the line break. */
  const plainLineEnd = (i: number): number => {
    while (!isBreak(i) && !isComment(i)) i++;
    return i;
  };

  /** A plain scalar in block context. Lines indented deeper than `parent` continue it. */
  const plain = (i: number, parent: number): Decoded => {
    let end = plainLineEnd(i);
    while (src[end] === "\n") {
      let next = end;
      // Blank lines are part of the scalar only when another line of it follows.
      while (src[next] === "\n" && isBreak(skipSpaces(next + 1)) && next < src.length) next = skipSpaces(next + 1);
      const start = skipSpaces(next + 1);
      if (isBreak(start) || src[start] === "#" || start - (next + 1) <= parent) break;
      end = plainLineEnd(start);
    }
    return slice(i, end);
  };

  /** A `|` or `>` scalar whose header starts at `i`, or undefined when it isn't one. */
  const block = (i: number, parent: number): Decoded | undefined => {
    const headerEnd = lineEnd(i);
    const header = /^[|>](?:[+-]?([1-9])?|([1-9])[+-]?)[ \t]*(?:[ \t]#.*)?$/.exec(src.slice(i, headerEnd));
    if (!header) return undefined;
    const explicit = header[1] ?? header[2];
    let indent = explicit === undefined ? undefined : Math.max(parent, 0) + Number(explicit);
    let text = "";
    const offsets: number[] = [];
    let end = headerEnd;
    while (end < src.length) {
      const start = end + 1;
      const stop = lineEnd(start);
      let first = start;
      while (src[first] === " ") first++;
      if (!isBreak(skipSpaces(first))) {
        const depth = first - start;
        if (depth <= parent || (indent !== undefined && depth < indent)) break;
        indent ??= depth;
        for (let p = start + indent; p < stop; p++) {
          text += src[p];
          offsets.push(p);
        }
      }
      text += "\n";
      offsets.push(stop);
      end = stop;
    }
    return { text, offsets, end };
  };

  /** Parse the `{...}` or `[...]` starting at `i` into `found`. Returns its end, or undefined when it's never closed. */
  const flow = (i: number, outer: Path, found: YamlScalar[], depth = 0): number | undefined => {
    if (depth > MAX_DEPTH) return undefined;
    const close = src[i] === "{" ? "}" : "]";
    const path = src[i] === "{" ? outer : [...outer, undefined];
    let key: string | undefined;
    let p = i + 1;
    while (p < src.length) {
      p = skipProperties(p);
      const ch = src[p]!;
      if (isBlank(p)) p++;
      else if (isComment(p)) p = lineEnd(p);
      else if (ch === close) return p + 1;
      else if (ch === ",") {
        key = undefined;
        p++;
      } else if (ch === "{" || ch === "[") {
        const end = flow(p, key === undefined ? path : [...path, key], found, depth + 1);
        if (end === undefined) return undefined;
        p = end;
      } else if (ch === "}" || ch === "]") return undefined;
      else {
        const isQuoted = ch === '"' || ch === "'";
        const value = isQuoted ? quoted(p) : flowPlain(p);
        if (value === undefined) return undefined;
        let after = value.end;
        while (after < src.length && (isBlank(after) || isComment(after))) after = isComment(after) ? lineEnd(after) : after + 1;
        if (key === undefined && src[after] === ":") {
          key = value.text;
          emit(undefined, path, value, true, found);
          p = after + 1;
        } else {
          emit(key, path, value, false, found);
          p = Math.max(value.end, p + 1);
        }
      }
    }
    return undefined;
  };

  /** A plain scalar inside a flow collection. `${{ ... }}` is kept whole although YAML wants it quoted there. */
  const flowPlain = (i: number): Decoded => {
    let p = i;
    while (p < src.length && !isComment(p)) {
      if (src.startsWith("${{", p)) {
        const end = src.indexOf("}}", p);
        if (end !== -1) {
          p = end + 2;
          continue;
        }
      }
      if (/[,[\]{}]/.test(src[p]!)) break;
      if (src[p] === ":" && (isBlank(p + 1) || /[,[\]{}]/.test(src[p + 1]!))) break;
      p++;
    }
    return slice(i, p);
  };

  /** Offset of the `:` that ends a plain key starting at `i`, or -1 when the line isn't `key: ...`. */
  const plainKeyEnd = (i: number): number => {
    for (const end = plainLineEnd(i); i < end; i++) if (src[i] === ":" && isBlank(i + 1)) return i;
    return -1;
  };

  /** Parse the value at `i` on the current line. Returns where to go on. */
  const value = (i: number, key: string | undefined, parent: number, path: Path): number => {
    let rest = i;
    if (src[i] === "|" || src[i] === ">") {
      const scalar = block(i, parent);
      if (scalar) {
        emit(key, path, scalar);
        return scalar.end;
      }
    } else if (src[i] === "{" || src[i] === "[") {
      const found: YamlScalar[] = [];
      const end = flow(i, key === undefined ? path : [...path, key], found);
      if (end !== undefined) {
        for (const scalar of found) out.push(scalar);
        rest = end;
      }
    } else if (src[i] === '"' || src[i] === "'") {
      const scalar = quoted(i);
      if (scalar) {
        emit(key, path, scalar);
        rest = scalar.end;
      }
    }
    if (rest !== i) {
      rest = skipSpaces(rest);
      if (isBreak(rest) || isComment(rest)) return lineEnd(rest);
    }
    const scalar = plain(rest, parent);
    emit(key, path, scalar);
    return lineEnd(scalar.end);
  };

  // A key whose value starts on a later line.
  let pending: { key: string; indent: number } | undefined;
  // The keys and lists (undefined) the current line is nested in, with the column each starts at.
  let open: { key: string | undefined; indent: number }[] = [];
  const enclosing = (column: number): Path => {
    open = open.filter((o) => o.indent < column);
    return open.map((o) => o.key);
  };
  let pos = 0;
  while (pos < src.length) {
    const lineStart = pos;
    let p = skipSpaces(pos);
    if (isBreak(p) || isComment(p) || /^(?:---|\.\.\.)(?=\s|$)/.test(src.slice(lineStart, lineStart + 4))) {
      if (src.startsWith("--- ", lineStart)) pos = value(skipProperties(skipSpaces(lineStart + 4)), undefined, -1, []) + 1;
      else pos = lineEnd(p) + 1;
      continue;
    }
    let parent = pending !== undefined && p - lineStart > pending.indent ? pending.indent : -1;
    let key = parent === -1 ? undefined : pending?.key;
    pending = undefined;
    while ((src[p] === "-" || src[p] === "?") && isBlank(p + 1)) {
      parent = p - lineStart;
      key = undefined;
      // A list may start at the same column as the key it belongs to.
      open = open.filter((o) => o.indent < parent || (o.indent === parent && o.key !== undefined));
      open.push({ key: undefined, indent: parent });
      p = skipSpaces(p + 1);
    }
    p = skipProperties(p);
    if (isBreak(p) || isComment(p)) {
      pos = lineEnd(p) + 1;
      continue;
    }
    const isQuoted = src[p] === '"' || src[p] === "'";
    const quotedKey = isQuoted ? quoted(p) : undefined;
    const colon = isQuoted ? (quotedKey ? skipSpaces(quotedKey.end) : -1) : /[{[|>]/.test(src[p]!) ? -1 : plainKeyEnd(p);
    if (colon !== -1 && src[colon] === ":" && isBlank(colon + 1)) {
      const indent = p - lineStart;
      const scalar = quotedKey ?? slice(p, colon);
      const name = scalar.text;
      const path = enclosing(indent);
      emit(undefined, path, scalar, true);
      open.push({ key: name, indent });
      const start = skipProperties(skipSpaces(colon + 1));
      if (isBreak(start) || isComment(start)) {
        pending = { key: name, indent };
        pos = lineEnd(start) + 1;
      } else pos = value(start, name, indent, path) + 1;
    } else {
      const path = enclosing(p - lineStart);
      pos = value(p, key, parent, key === undefined ? path : path.slice(0, -1)) + 1;
    }
  }
  return out;
}
