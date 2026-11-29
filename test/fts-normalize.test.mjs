import test from 'node:test';
import assert from 'node:assert/strict';
import { FTS_NORMALIZE_LIMITS, ftsTokenColumns, normalizeFtsFields } from '../src/fts-normalize.mjs';

const tokenSet = value => new Set(value.split(' ').filter(Boolean));
const mustContain = (actual, ...expected) => { for (const value of expected) assert.ok(tokenSet(actual).has(value), `missing token ${JSON.stringify(value)} in ${JSON.stringify(actual)}`); };
const mustNotContain = (actual, ...forbidden) => { for (const value of forbidden) assert.ok(!tokenSet(actual).has(value), `unexpected token ${JSON.stringify(value)} in ${JSON.stringify(actual)}`); };
const throwsCode = (fn, code) => assert.throws(fn, error => error.code === code);

test('Chinese contiguous runs produce stable sliding bigrams plus original phrase', () => {
  const result=normalizeFtsFields({title:'权限交集',summary:'中文检索',content:'日本語と韓国어',keywords:[]});
  mustContain(result.cjk_bigram_tokens,'权限交集','权限','限交','交集','中文检索','中文','文检','检索','日本語と韓国어','日本','本語','語と','と韓','韓国','国어');
  assert.deepEqual(normalizeFtsFields({title:'权限交集',summary:'中文检索',content:'日本語と韓国어'}),result);
});
test('code identifiers, acronyms, snake case, paths and error codes retain exact forms and split', () => {
  const result=normalizeFtsFields({title:'ContextCheckpoint',summary:'user_acl_epoch',content:'src/auth/policy.py ERR_AUTH_DENIED HTTPServer parseHTTPResponse',keywords:['E_CONN_RESET']});
  mustContain(result.code_symbol_tokens,
    'ContextCheckpoint','contextcheckpoint','Context','Checkpoint','context','checkpoint',
    'user_acl_epoch','user','acl','epoch','src/auth/policy.py','src/auth/policy.py','src','auth','policy','py',
    'ERR_AUTH_DENIED','err_auth_denied','ERR','AUTH','DENIED','err','auth','denied','HTTPServer','httpserver','HTTP','Server','parseHTTPResponse','parse','Response','E_CONN_RESET','e_conn_reset');
});
test('compatibility characters normalize with NFKC while exact source spelling remains indexed', () => {
  const result=normalizeFtsFields({title:'ＣｏｎｔｅｘｔＣｈｅｃｋｐｏｉｎｔ ﬃ',summary:'ＡＢＣ１２３',content:'／ｓｒｃ／ａｕｔｈ／ｐｏｌｉｃｙ．ｐｙ'});
  mustContain(result.title_summary_tokens,'contextcheckpoint','ffi','abc123');
  mustContain(result.code_symbol_tokens,'ＣｏｎｔｅｘｔＣｈｅｃｋｐｏｉｎｔ','contextcheckpoint','context','checkpoint','／ｓｒｃ／ａｕｔｈ／ｐｏｌｉｃｙ．ｐｙ','/src/auth/policy.py','src','auth','policy','py');
});
test('punctuation, FTS operators and whitespace never become empty or executable syntax tokens', () => {
  const result=normalizeFtsFields({title:'AND OR NOT NEAR * : " ()',summary:'',content:'',keywords:['a','',':','汉']});
  assert.equal(result.title_summary_tokens,'and near not or');
  assert.equal(result.cjk_bigram_tokens,'');
  assert.equal(result.keywords_tokens,'a 汉');
  for(const value of Object.values(result))assert.ok(!/[\r\n\t]/u.test(value));
});
test('single CJK and one-letter tokens are preserved without invented bigrams', () => {
  const result=normalizeFtsFields({title:'中 A',summary:'x y',content:'猫'});
  mustContain(result.title_summary_tokens,'中','a','x','y');
  assert.equal(result.cjk_bigram_tokens,'');
});
test('keywords are canonicalized, deduplicated and sorted deterministically', () => {
  const result=normalizeFtsFields({title:'Policy',summary:'POLICY',keywords:['acl','ＡＣＬ','Epoch','acl']});
  assert.equal(result.keywords_tokens,'acl epoch');
  assert.equal(result.title_summary_tokens,'policy');
});
test('all output columns are deterministic and FTS helper tuple preserves column order', () => {
  const input={title:'项目 ACL',summary:'ContextCheckpoint',content:'src/auth/policy.py',keywords:['owner_agent_id']};
  const first=normalizeFtsFields(input),second=normalizeFtsFields(input);
  assert.deepEqual(first,second);
  assert.deepEqual(ftsTokenColumns(input),[first.title_summary_tokens,first.cjk_bigram_tokens,first.code_symbol_tokens,first.keywords_tokens]);
});
test('Chinese prose and punctuation never become one oversized code composite', () => {
  const long='这是一段关于权限交集和来源校验的中文正文，包含分号；等号=、尖括号<>和问号?。';
  const result=normalizeFtsFields({title:'自然语言',summary:'',content:long});
  assert.ok(result.code_symbol_tokens.length < long.length*4);
  mustContain(result.cjk_bigram_tokens,'权限','限交','来源','校验');
  mustNotContain(result.code_symbol_tokens,'这是一段关于权限交集和来源校验的中文正文，包含分号；等号=、尖括号<>和问号?。');
});

test('invalid shape, non-text, control bytes, excessive sizes and token explosions fail boundedly', () => {
  throwsCode(()=>normalizeFtsFields(null),'INVALID');
  throwsCode(()=>normalizeFtsFields({title:4}),'INVALID');
  throwsCode(()=>normalizeFtsFields({title:'nul\0byte'}),'INVALID');
  throwsCode(()=>normalizeFtsFields({title:'bad\u0007bell'}),'INVALID');
  throwsCode(()=>normalizeFtsFields({title:'x'.repeat(FTS_NORMALIZE_LIMITS.maxFieldChars+1)}),'QUOTA');
  throwsCode(()=>normalizeFtsFields({title:'x'.repeat(FTS_NORMALIZE_LIMITS.maxFieldChars),summary:'y'.repeat(FTS_NORMALIZE_LIMITS.maxFieldChars)}),'QUOTA');
  throwsCode(()=>normalizeFtsFields({title:'x'.repeat(FTS_NORMALIZE_LIMITS.maxTokenChars+1)}),'QUOTA');
  throwsCode(()=>normalizeFtsFields({title:'ok',keywords:Array(FTS_NORMALIZE_LIMITS.maxKeywords+1).fill('x')}),'INVALID');
});
test('line and tab separators normalize as whitespace', () => {
  const result=normalizeFtsFields({title:'line1\nline2',summary:'tab\tword',content:'return\rvalue'});
  mustContain(result.title_summary_tokens,'line1','line2','tab','word');
  mustContain(result.code_symbol_tokens,'return','value');
});
