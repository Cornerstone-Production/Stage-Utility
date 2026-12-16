// Test guards use a small scanner because they need complete console calls, including nested templates.

/** Include debug because it reaches the terminal even though /log excludes it. */
export const CONSOLE_LEVELS = ["log", "info", "warn", "error", "debug"] as const;

const HEAD = new RegExp(`console\\.(?:${CONSOLE_LEVELS.join("|")})\\s*\\(`, "g");

/** Skip comment-only lines without stripping comments wholesale. */
const isComment = (l: string): boolean => /^\s*(\/\/|\*|\/\*)/.test(l);

/** An unbalanced call over-includes so the guard fails loudly on incomplete input. */
function matchingParen(source: string, open: number): number {
  const stack: string[] = [];
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    const top = stack[stack.length - 1];
    if (top === '"' || top === "'") {
      if (c === "\\") i++;
      else if (c === top) stack.pop();
      continue;
    }
    if (top === "`") {
      if (c === "\\") i++;
      else if (c === "`") stack.pop();
      else if (c === "$" && source[i + 1] === "{") {
        stack.push("${");
        i++;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") stack.push(c);
    else if (c === "(" || c === "[" || c === "{") stack.push(c);
    else if (c === ")" || c === "]" || c === "}") {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return source.length - 1;
}

/** One console call as source text, however many lines it spans, with the line
 *  its `console.` starts on. */
export interface ConsoleCall {
  line: number;
  /** From the call's own `(` through its matching `)`, inclusive. */
  text: string;
}

/** Every console call in `source`, whole. */
export function consoleCalls(source: string): ConsoleCall[] {
  const calls: ConsoleCall[] = [];
  let offset = 0;
  source.split("\n").forEach((line, i) => {
    const start = offset;
    offset += line.length + 1;
    if (isComment(line)) return;
    const re = new RegExp(HEAD.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const open = start + m.index + m[0].length - 1;
      calls.push({ line: i + 1, text: source.slice(open, matchingParen(source, open) + 1) });
    }
  });
  return calls;
}

/**
 * The TOP-LEVEL arguments of one captured call, as source text.
 *
 * Split on the commas that are actually separators: not the ones inside a
 * nested call, an array, an object, a quoted string or a template's `${…}`. A
 * splitter that cut on every comma would read `scrub(a, b)` as two arguments and
 * excuse the second for not starting with `scrub(`.
 */
export function consoleArguments(callText: string): string[] {
  const args: string[] = [];
  const stack: string[] = [];
  let current = "";
  for (let i = 1; i < callText.length; i++) {
    const c = callText[i];
    const top = stack[stack.length - 1];
    if (top === '"' || top === "'") {
      current += c;
      if (c === "\\") current += callText[++i] ?? "";
      else if (c === top) stack.pop();
      continue;
    }
    if (top === "`") {
      current += c;
      if (c === "\\") current += callText[++i] ?? "";
      else if (c === "`") stack.pop();
      else if (c === "$" && callText[i + 1] === "{") {
        stack.push("${");
        current += callText[++i];
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") stack.push(c);
    else if (c === "(" || c === "[" || c === "{") stack.push(c);
    else if (c === ")" || c === "]" || c === "}") {
      if (c === ")" && stack.length === 0) break; // the call's own closing paren
      stack.pop();
    } else if (c === "," && stack.length === 0) {
      args.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  if (current.trim() !== "") args.push(current);
  return args.map((a) => a.trim());
}

export function isLiteralExpression(text: string): boolean {
  const stack: string[] = [];
  let outsideLiterals = "";
  let sawLiteral = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const top = stack[stack.length - 1];
    if (top === '"' || top === "'") {
      if (c === "\\") i++;
      else if (c === top) stack.pop();
      continue;
    }
    if (top === "`") {
      if (c === "\\") i++;
      else if (c === "`") stack.pop();
      else if (c === "$" && text[i + 1] === "{") {
        stack.push("${");
        i++;
      }
      continue;
    }
    // Inside a `${…}`, or at the top level: both are code.
    if (c === '"' || c === "'" || c === "`") {
      stack.push(c);
      if (stack.length === 1) sawLiteral = true;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      stack.push(c);
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      stack.pop();
      continue;
    }
    if (stack.length === 0) outsideLiterals += c;
  }
  return stack.length === 0 && sawLiteral && /^[\s+]*$/.test(outsideLiterals);
}

export function isScrubCall(text: string): boolean {
  const head = /^scrub(?:Error|Cause)?\s*\(/.exec(text);
  if (!head) return false;
  const open = head[0].length - 1;
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    const top = stack[stack.length - 1];
    if (top === '"' || top === "'") {
      if (c === "\\") i++;
      else if (c === top) stack.pop();
      continue;
    }
    if (top === "`") {
      if (c === "\\") i++;
      else if (c === "`") stack.pop();
      else if (c === "$" && text[i + 1] === "{") {
        stack.push("${");
        i++;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") stack.push(c);
    else if (c === "(" || c === "[" || c === "{") stack.push(c);
    else if (c === ")" || c === "]" || c === "}") {
      stack.pop();
      // The scrub call has closed. Anything after it is concatenated on.
      if (stack.length === 0) return text.slice(i + 1).trim() === "";
    }
  }
  return false;
}

// Keep outside data out of the format string.
// A %s directive in that position consumes the next argument, including an error.
// This applies only when an argument follows the format string.
function formatStringOffender(args: string[]): boolean {
  return args.length > 1 && args[0].includes("${");
}

/** Something in `source` that reaches a log line unsafely. */
export interface LogOffender {
  line: number;
  /** Which of the three rules it broke. */
  kind: "interpolation" | "argument" | "format-string";
  text: string;
}

export function logOffenders(source: string): LogOffender[] {
  const out: LogOffender[] = [];
  for (const call of consoleCalls(source)) {
    for (const m of call.text.matchAll(/\$\{([^}]*)\}/g)) {
      if (!m[1].includes("scrub(") && !m[1].includes("scrubCause(")) {
        out.push({ line: call.line, kind: "interpolation", text: m[0].replace(/\s+/g, " ") });
      }
    }
    const args = consoleArguments(call.text);
    for (const argument of args) {
      if (argument === "") continue;
      if (isLiteralExpression(argument) || isScrubCall(argument)) continue;
      out.push({ line: call.line, kind: "argument", text: argument.replace(/\s+/g, " ").slice(0, 120) });
    }
    if (formatStringOffender(args)) {
      out.push({
        line: call.line,
        kind: "format-string",
        text: `${args[0].replace(/\s+/g, " ").slice(0, 100)} … + ${args.length - 1} more argument(s)`,
      });
    }
  }
  return out;
}

/** Just the format-string rule, for the tree-wide sweep — the only one of the
 *  three that needs no judgement about where a value came from. */
export function formatStringOffenders(source: string): LogOffender[] {
  return logOffenders(source).filter((o) => o.kind === "format-string");
}

/** `file:line  kind  text`, the form both guards report offenders in. */
export function describeOffender(file: string, o: LogOffender): string {
  return `${file}:${o.line}  ${o.kind}  ${o.text}`;
}
