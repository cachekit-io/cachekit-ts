/**
 * Finds the TypeScript code fences in a Markdown or MDX file and type-checks
 * them with the compiler API, so a documentation example that stops compiling
 * fails the test run. The repository's CONTRIBUTING.md documents the fence
 * tags this reads. cachekit-ts and the docs site carry identical copies of
 * this file: change both together.
 *
 * Off-the-shelf tools were tried first and do not fit these docs:
 * vite-plugin-doctest transforms `.md` only, rejects static `import` in a
 * fence and strips types without checking them; typescript-docs-verifier
 * compiles each fence alone, with no shared setup, and its opt-out is an HTML
 * comment, which MDX rejects.
 */
import ts from 'typescript';

export interface Fence {
  /** Path of the Markdown file, as given to {@link extractFences}. */
  file: string;
  /** 1-based line of the opening fence. */
  line: number;
  code: string;
  /** True when the info string carries the `run` tag. */
  run: boolean;
  /** The `skip="…"` reason, when the fence opts out of checking. */
  skip?: string;
  /**
   * The `member-of="Type"` type, when the fence documents members of a type
   * (signatures, not statements): the real type must satisfy them.
   */
  memberOf?: string;
}

const LANGS = new Set(['ts', 'typescript']);
// Any indent, not CommonMark's 0-3 spaces: in MDX a fence inside a component
// or a list item is indented, and must not be skipped.
const OPEN = /^([ \t]*)(`{3,}|~{3,})\s*([^\s`]*)(.*)$/;

/** Reads every `ts`/`typescript` fence in a Markdown or MDX document. */
export function extractFences(file: string, text: string): Fence[] {
  const fences: Fence[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i]);
    if (!open) continue;
    const [, indent, marker, lang, meta] = open;
    const start = i;
    const body: string[] = [];
    for (i++; i < lines.length; i++) {
      // A closer is indented at most 3 spaces past its opener (CommonMark),
      // so a deeper ``` inside the code, such as in a comment, does not close it.
      const close = lines[i].trim();
      const closeIndent = lines[i].length - lines[i].trimStart().length;
      if (
        closeIndent <= indent.length + 3 &&
        close.startsWith(marker) &&
        /^(`+|~+)$/.test(close) &&
        close[0] === marker[0]
      ) {
        break;
      }
      // Strip the fence's own indent, as Markdown does.
      body.push(lines[i].replace(new RegExp(`^[ \\t]{0,${indent.length}}`), ''));
    }
    if (i === lines.length) throw new Error(`${file}:${start + 1}: unclosed code fence`);
    if (!LANGS.has(lang.toLowerCase())) continue;
    const skip = /\bskip="([^"]+)"/.exec(meta)?.[1];
    if (/\bskip\b/.test(meta) && !skip) {
      throw new Error(`${file}:${start + 1}: skip needs a reason, as skip="…"`);
    }
    fences.push({
      file,
      line: start + 1,
      code: body.join('\n'),
      run: /\brun\b/.test(meta),
      skip,
      memberOf: /\bmember-of="([^"]+)"/.exec(meta)?.[1],
    });
  }
  return fences;
}

/** The virtual file name a fence is compiled under, unique per fence. */
function fenceFileName(dir: string, fence: Fence, index: number): string {
  const base = fence.file.replace(/[^A-Za-z0-9]+/g, '_');
  return ts.sys.resolvePath(`${dir}/__fence_${base}_L${fence.line}_${index}.ts`);
}

export interface CheckOptions {
  /** Directory the virtual fence files live in; imports resolve from here. */
  dir: string;
  compilerOptions: ts.CompilerOptions;
  /**
   * A `.ts` file of `declare global` names fences assume in scope. Not a
   * `.d.ts`: with skipLibCheck on, an error in a `.d.ts` is never reported.
   */
  ambient: string;
}

/**
 * Rewrites each method signature as a function-typed property, keeping every
 * line where it was: `get<T>(key: string): R` becomes `get: <T>(key: string) => R`.
 * TypeScript compares method parameters bivariantly, so a documented
 * parameter type wider than the real one would pass; a property's function
 * type is compared strictly.
 */
function strictMembers(code: string): string {
  const prefix = 'type __T = {\n';
  const text = `${prefix}${code}\n};`;
  const source = ts.createSourceFile('members.ts', text, ts.ScriptTarget.Latest, true);
  const edits: { start: number; end: number; text: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isMethodSignature(node) && node.type) {
      const nameEnd = (node.questionToken ?? node.name).end;
      edits.push({ start: nameEnd, end: nameEnd, text: ': ' });
      const colon = node
        .getChildren(source)
        .find((child) => child.kind === ts.SyntaxKind.ColonToken);
      if (colon) edits.push({ start: colon.getStart(source), end: colon.end, text: ' =>' });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  let out = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out.slice(prefix.length, out.length - '\n};'.length);
}

// Lines fenceSource puts above a `member-of` fence's code.
const MEMBER_PREFIX_LINES = 2;

/** The module source a fence is compiled as. */
function fenceSource(fence: Fence): string {
  // `export {}` makes each fence a module, so a fence's own `const cache`
  // shadows the ambient one instead of clashing with it.
  if (!fence.memberOf) return `${fence.code}\nexport {};\n`;
  // The documented members form a type the real one must be assignable to: a
  // renamed or missing member, a different return type, or a parameter type
  // the real member does not accept fails. A documented parameter the real
  // member lacks does not, because a function with fewer parameters is
  // assignable to one with more.
  return [
    `import type { ${fence.memberOf} as __Actual } from '@cachekit-io/cachekit';`,
    'type __Documented = {',
    strictMembers(fence.code),
    '};',
    'declare const __actual: __Actual;',
    'export const __check: __Documented = __actual;',
    '',
  ].join('\n');
}

/**
 * Type-checks every fence in one program. Returns each fence's diagnostics as
 * `file:line: message` strings, keyed by the fence's index in `fences`. A
 * skipped fence is left out of the program, so it cannot affect the others.
 */
export function checkFences(
  fences: readonly Fence[],
  options: CheckOptions
): Map<number, string[]> {
  const files = new Map<string, number>();
  const sources = new Map<string, string>();
  fences.forEach((fence, index) => {
    if (fence.skip) return;
    const name = fenceFileName(options.dir, fence, index);
    files.set(name, index);
    sources.set(name, fenceSource(fence));
  });

  const host = ts.createCompilerHost(options.compilerOptions, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, onError, shouldCreate) => {
    const text = sources.get(name);
    return text === undefined
      ? getSourceFile(name, languageVersion, onError, shouldCreate)
      : ts.createSourceFile(name, text, languageVersion, true);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => sources.has(name) || fileExists(name);
  const readFile = host.readFile.bind(host);
  host.readFile = (name) => sources.get(name) ?? readFile(name);

  const program = ts.createProgram(
    [...sources.keys(), options.ambient],
    options.compilerOptions,
    host
  );
  const result = new Map<number, string[]>(fences.map((_, index) => [index, []]));
  const diagnostics = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()];
  for (const name of [...sources.keys(), options.ambient]) {
    const sourceFile = program.getSourceFile(name);
    if (sourceFile) {
      diagnostics.push(
        ...program.getSyntacticDiagnostics(sourceFile),
        ...program.getSemanticDiagnostics(sourceFile)
      );
    }
  }
  for (const diagnostic of diagnostics) {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    const index = diagnostic.file ? files.get(diagnostic.file.fileName) : undefined;
    if (index === undefined || !diagnostic.file || diagnostic.start === undefined) {
      // A diagnostic outside the fences (options, the ambient file) breaks
      // every fence's check, so report it on all of them.
      const where =
        diagnostic.file && diagnostic.start !== undefined
          ? `${diagnostic.file.fileName}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1}: `
          : '';
      for (const list of result.values()) list.push(`${where}TS${diagnostic.code}: ${message}`);
      continue;
    }
    const fence = fences[index];
    let { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    if (fence.memberOf) line -= MEMBER_PREFIX_LINES;
    const codeLines = fence.code.split('\n').length;
    // A line outside the fence's code (the member-of wrapper) is reported on
    // the opening fence line.
    const at = line >= 0 && line < codeLines ? fence.line + 1 + line : fence.line;
    result.get(index)!.push(`${fence.file}:${at}: TS${diagnostic.code}: ${message}`);
  }
  return result;
}
