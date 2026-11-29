const MAX_FIELD_CHARS = 64 * 1024;
const MAX_TOTAL_CHARS = 256 * 1024;
const MAX_TOKENS_PER_COLUMN = 50_000;
const MAX_TOKEN_CHARS = 512;
const MAX_KEYWORDS = 2_000;

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const CONTROL = /\p{Cc}/u;
const TOKEN_SPLIT = /[^\p{L}\p{N}\p{M}]+/u;
const CODE_ATOM = /[\p{L}\p{N}\p{M}]+/gu;
const CODE_COMPOSITE = /[\p{L}\p{N}\p{M}_./:\uFF0F\uFF0E\uFF1A\uFF0D\uFF3F-]+/gu;

function checkedText(value, name, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return '';
    fail('INVALID', `${name} must be text`);
  }
  if (typeof value !== 'string') fail('INVALID', `${name} must be text`);
  if (value.length > MAX_FIELD_CHARS) fail('QUOTA', `${name} exceeds ${MAX_FIELD_CHARS} characters`);
  for (const char of value) {
    if (CONTROL.test(char) && char !== '\n' && char !== '\r' && char !== '\t') {
      fail('INVALID', `${name} contains a control character`);
    }
  }
  return value;
}

function normalizeInput(value) {
  // NFKC makes compatibility forms (full-width Latin, ligatures, etc.) searchable
  // through one deterministic canonical token representation.
  return value.normalize('NFKC').replace(/[\t\r\n]+/gu, ' ').toLocaleLowerCase('und');
}

function pushToken(tokens, token) {
  if (!token) return;
  if (token.length > MAX_TOKEN_CHARS) fail('QUOTA', 'FTS token exceeds maximum length');
  tokens.add(token);
  if (tokens.size > MAX_TOKENS_PER_COLUMN) fail('QUOTA', 'FTS preprocessing produced too many tokens');
}

function textTokens(value) {
  const tokens = new Set();
  const normalized = normalizeInput(value);
  for (const part of normalized.split(TOKEN_SPLIT)) {
    if (part && Array.from(part).some(char => WORD_CHAR.test(char))) pushToken(tokens, part);
  }
  return [...tokens].sort();
}

function cjkTokens(values) {
  const tokens = new Set();
  for (const value of values) {
    const normalized = value.normalize('NFKC');
    for (const match of normalized.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)) {
      const phrase = match[0];
      const chars = Array.from(phrase);
      if (chars.length < 2) continue;
      pushToken(tokens, phrase);
      for (let index = 0; index + 1 < chars.length; index++) pushToken(tokens, chars[index] + chars[index + 1]);
    }
  }
  return [...tokens].sort();
}

function splitIdentifier(identifier) {
  const compatibility = identifier.normalize('NFKC');
  const parts = compatibility
    // acronym-to-word boundary: HTTPServer -> HTTP + Server
    .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, '$1 $2')
    // lower/digit-to-upper boundary: camelCase, SHA256Hash
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
    // preserve acronym and numeric components as searchable atoms
    .match(CODE_ATOM) ?? [];
  return parts;
}

function codeTokens(values) {
  const tokens = new Set();
  for (const value of values) {
    // Keep complete source identifiers (including _ / . : - separators),
    // then add their canonical forms and deterministic searchable components.
    for (const match of value.matchAll(CODE_COMPOSITE)) {
      const exactComposite = match[0];
      if (!Array.from(exactComposite).some(char => WORD_CHAR.test(char))) continue;
      pushToken(tokens, exactComposite);
      const normalizedComposite = exactComposite.normalize('NFKC');
      pushToken(tokens, normalizedComposite.toLocaleLowerCase('und'));
      for (const exact of normalizedComposite.match(CODE_ATOM) ?? []) {
        pushToken(tokens, exact);
        pushToken(tokens, exact.toLocaleLowerCase('und'));
        const parts = splitIdentifier(exact);
        for (const part of parts) {
          pushToken(tokens, part);
          pushToken(tokens, part.toLocaleLowerCase('und'));
        }
      }
    }
  }
  return [...tokens].sort();
}

/**
 * Deterministically preprocesses user-facing memory fields for SQLite FTS5.
 * This helper only tokenizes text; callers must apply ACL/state filtering before
 * FTS queries and still reauthorize every returned record in the canonical DB.
 *
 * @param {{title:string,summary?:string,content?:string,keywords?:string[]}} input
 * @returns {{title_summary_tokens:string,cjk_bigram_tokens:string,code_symbol_tokens:string,keywords_tokens:string}}
 */
export function normalizeFtsFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID', 'FTS input must be an object');
  const title = checkedText(input.title, 'title');
  const summary = checkedText(input.summary, 'summary', { optional: true });
  const content = checkedText(input.content, 'content', { optional: true });
  const rawKeywords = input.keywords === undefined || input.keywords === null ? [] : input.keywords;
  if (!Array.isArray(rawKeywords) || rawKeywords.length > MAX_KEYWORDS) fail('INVALID', `keywords must be an array of at most ${MAX_KEYWORDS} strings`);
  const keywords = rawKeywords.map((word, index) => checkedText(word, `keywords[${index}]`));
  const values = [title, summary, content, ...keywords];
  const total = values.reduce((sum, value) => sum + value.length, 0);
  if (total > MAX_TOTAL_CHARS) fail('QUOTA', `FTS input exceeds ${MAX_TOTAL_CHARS} characters`);

  const titleSummary = textTokens(`${title} ${summary}`);
  const cjk = cjkTokens(values);
  const code = codeTokens([title, summary, content, ...keywords]);
  const keywordTokens = new Set();
  for (const keyword of keywords) for (const token of textTokens(keyword)) pushToken(keywordTokens, token);

  return {
    title_summary_tokens: titleSummary.join(' '),
    cjk_bigram_tokens: cjk.join(' '),
    code_symbol_tokens: code.join(' '),
    keywords_tokens: [...keywordTokens].sort().join(' '),
  };
}

/** Convert normalized columns to the FTS5 argument tuple (memory_id/revision/project are caller-owned). */
export function ftsTokenColumns(input) {
  const { title_summary_tokens, cjk_bigram_tokens, code_symbol_tokens, keywords_tokens } = normalizeFtsFields(input);
  return [title_summary_tokens, cjk_bigram_tokens, code_symbol_tokens, keywords_tokens];
}

export const FTS_NORMALIZE_LIMITS = Object.freeze({
  maxFieldChars: MAX_FIELD_CHARS,
  maxTotalChars: MAX_TOTAL_CHARS,
  maxTokensPerColumn: MAX_TOKENS_PER_COLUMN,
  maxTokenChars: MAX_TOKEN_CHARS,
  maxKeywords: MAX_KEYWORDS,
});

function fail(code, message) {
  const error = new Error(message);
  error.name = 'FtsNormalizeError';
  error.code = code;
  throw error;
}
