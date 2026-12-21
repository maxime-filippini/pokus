/** Lowercase Python keywords: valid by the identifier pattern, yet unusable as names in code. */
const pythonKeywords: ReadonlySet<string> = new Set([
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

export const isPythonKeyword = (word: string) => pythonKeywords.has(word);

/** A variable name for a snake_case workspace name, with PEP 8's trailing `_` for keywords. */
export const pythonVariable = (name: string) => (isPythonKeyword(name) ? `${name}_` : name);
