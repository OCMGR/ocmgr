import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { docsUrl, GUIDE_PAGES } from '../apps/web/src/lib/docs.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) =>
    item.isDirectory()
      ? files(join(dir, item.name))
      : /\.tsx?$/.test(item.name)
        ? [join(dir, item.name)]
        : [],
  );
}
export function publicSiteContract() {
  const urls = new Set(Object.values(GUIDE_PAGES));
  for (const file of files(join(root, 'apps/web/src'))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'docsUrl'
      ) {
        const [page, anchor] = node.arguments;
        if (page && ts.isStringLiteral(page)) {
          if (anchor && !ts.isStringLiteral(anchor))
            throw new Error(`Unresolved docs anchor in ${file}`);
          urls.add(
            docsUrl(page.text, anchor && ts.isStringLiteral(anchor) ? anchor.text : undefined),
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  urls.add('https://ocmgr.com/docs/self-hosting/profiles');
  const sinks = readFileSync(join(root, 'test/fixtures/site/sinks.md'), 'utf8');
  const snowflake = [
    ...sinks.matchAll(
      /^CREATE TABLE IF NOT EXISTS OCMGR_TEST\.PUBLIC\.OCMGR_(?:MEMBERS|ORGANISATIONS) \([\s\S]*?^\);|^GRANT SELECT, INSERT, UPDATE ON TABLE OCMGR_TEST\.PUBLIC\.OCMGR_(?:MEMBERS|ORGANISATIONS) TO ROLE OCMGR_WRITER;$/gm,
    ),
  ].map((match) => match[0]);
  if (snowflake.length !== 4)
    throw new Error('Expected two example tables and two grants in test/fixtures/site/sinks.md');
  return { links: [...urls].sort(), snowflake };
}
