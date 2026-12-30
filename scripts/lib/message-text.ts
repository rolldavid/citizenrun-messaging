import ts from 'typescript';

// What people wrote (the body of a message, the name of a group, of its invitations and of a file) is
// read and written in one file of the store for rooms and in one for two people. One more makes the
// copies for somebody else: a report, a court, the file with a person's own data. This finds a statement
// of any other file that names it.

/** The files that may, and the one that says which columns there are. */
const ALLOWED = /\/server\/store\/(?:text|direct-text|copies|tables)\.ts$/;
/** The files that take it away: they may say that it is nothing, and ask whether it is. */
const ENDS = /\/server\/store\/(?:text-end|direct-text-end)\.ts$/;
const EMPTY = /\b(?:body|last_preview)\s*(?:=|is|is\s+not)\s+null\b/gi;
const CHECKED = /^packages\/[^/]+\/src\/server\/store\/(?!testing\/).*(?<!\.test)\.ts$/;

/** Columns whose name alone tells what they hold. */
const WORDS = /\b(?:body|group_name|last_preview)\b/i;
/** `name` is a column of other tables too. */
const NAMED = /\b(?:rooms|chat_attachments)\b/i;
/**
 * Reads every column, those among them. A table within a statement, `from (select * …)`, gives nothing
 * away: what leaves is what the statement around it names. Nor does what unnest() makes of a parameter.
 */
const ALL_COLUMNS =
  /(?:(?<!\b(?:from|lateral)\s*\(\s*)\bselect|\breturning|,)\s+(?:\w+\.)?\*(?!\s+from\s+unnest\((?:[^()]|\([^()]*\))*\)\s*(?:[)`]|$))/i;
/** Calls that write a statement without a word of SQL in it. */
const BUILDERS: ReadonlySet<string> = new Set([
  'select',
  'selectDistinct',
  'selectDistinctOn',
  'insert',
  'update',
  'returning',
  'raw',
]);
const PROPERTIES: ReadonlySet<string> = new Set(['body', 'groupName', 'lastPreview']);

/** The places of a file that reach for what people wrote and may not. */
export function textOutside(name: string, source: string): string[] {
  if (!CHECKED.test(name) || ALLOWED.test(name)) {
    return [];
  }
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];
  const found = (node: ts.Node, what: string): void => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    problems.push(
      `${name}:${String(line + 1)} ${what}; that belongs in store/text.ts, direct-text.ts or copies.ts`,
    );
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTemplateLiteral(node) || ts.isStringLiteral(node)) {
      const text = ENDS.test(name) ? node.getText().replaceAll(EMPTY, '') : node.getText();
      if (
        WORDS.test(text) ||
        ALL_COLUMNS.test(text) ||
        (NAMED.test(text) && /\bname\b/i.test(text))
      ) {
        found(node, 'reads or writes what people wrote');
        return;
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (PROPERTIES.has(node.name.text)) {
        found(node, `uses ${node.name.text}`);
      } else if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
        if (BUILDERS.has(node.name.text)) {
          found(node, `builds a statement with ${node.name.text}()`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}
