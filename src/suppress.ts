/**
 * Building `lory-ignore` comments. Free of `vscode` imports so it runs under
 * plain `node --test`.
 */

/**
 * Line-comment syntax per language.
 *
 * Only languages in the default `lory.languages` list are covered; anything
 * else gets `//`, which is wrong for a handful but harmless: the developer
 * sees the inserted line immediately and can fix it.
 */
export function commentFor(languageId: string, text: string): string {
  const safe = sanitizeCommentText(text);
  switch (languageId) {
    case 'python':
    case 'ruby':
    case 'shellscript':
    case 'yaml':
    case 'dockerfile':
    case 'terraform':
    case 'powershell':
    case 'perl':
    case 'r':
    case 'elixir':
      return `# ${safe}`;
    case 'sql':
    case 'lua':
    case 'haskell':
      return `-- ${safe}`;
    case 'html':
    case 'xml':
    case 'vue':
    case 'svelte':
    case 'markdown':
      return `<!-- ${safe} -->`;
    case 'css':
      return `/* ${safe} */`;
    default:
      return `// ${safe}`;
  }
}

/**
 * Make free text (a finding title, a reason the developer typed) safe inside a
 * one-line comment: no line breaks, and nothing that would close a block or
 * HTML comment early and turn the rest of the line into code.
 */
export function sanitizeCommentText(text: string): string {
  return text
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\*\//g, '* /')
    .replace(/--+>/g, '- ->')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** The comment inserted when a developer marks a finding as a false positive. */
export function falsePositiveComment(languageId: string, title: string, reason: string): string {
  const why = reason.trim();
  return commentFor(
    languageId,
    `lory-ignore false positive: ${title}${why ? ` (${why})` : ''}`
  );
}
