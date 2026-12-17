import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  REDACTED, redactText, redactString, redactDeep, redactJsonLine, redactFileText, redactRecordLine, findSecrets, REDACT_RULE_IDS,
} from '../src/main/redact.ts';

/*
 * 「KiroLex 自己的记录里不要留凭证明文」（2026-12-17）：写盘 / 落日志前遮住凭证，保留能认出来的类型前缀；
 * 普通的哈希、git sha、UUID、会话 id、长英文不许被误伤（这些是跨会话查历史、诊断 grep 要用的东西）。
 */

const AK = 'AKIAIOSFODNN7EXAMPLE';
const SK = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

describe('各类凭证都被遮，保留类型前缀', () => {
  test('AWS access key id：保留 AKIA 和后 4 位', () => {
    const r = redactText(`key is ${AK} ok`);
    assert.equal(r.text, `key is AKIA…MPLE${REDACTED} ok`);
    assert.equal(r.hits.length, 1);
    assert.equal(r.hits[0].rule, 'aws-access-key-id');
    /* 预览：遮前 / 遮后各前 6 个字符（从改动处起） */
    assert.equal(r.hits[0].before.length, 6);
    assert.ok(!r.text.includes(AK));
    assert.match(redactText('ASIAY34FZKBOKMUTVV7A').text, /^ASIA…VV7A\[已遮\]$/);
  });

  test('aws_secret_access_key= / "secretAccessKey" / AWS_SECRET_ACCESS_KEY', () => {
    assert.equal(redactText(`aws_secret_access_key=${SK}`).text, `aws_secret_access_key=${REDACTED}`);
    assert.equal(redactText(`aws_secret_access_key = ${SK}`).text, `aws_secret_access_key = ${REDACTED}`);
    assert.equal(redactText(`export AWS_SECRET_ACCESS_KEY="${SK}"`).text, `export AWS_SECRET_ACCESS_KEY="${REDACTED}"`);
    assert.equal(redactText(`{"secretAccessKey": "${SK}"}`).text, `{"secretAccessKey": "${REDACTED}"}`);
    assert.equal(redactText(`{"SecretAccessKey":"${SK}","AccessKeyId":"${AK}"}`).text,
      `{"SecretAccessKey":"${REDACTED}","AccessKeyId":"AKIA…MPLE${REDACTED}"}`);
  });

  test('JSON 转义过的一层（日志里的工具输出）也认', () => {
    const s = `"output":"{\\"SecretAccessKey\\":\\"${SK}\\"}"`;
    const out = redactText(s).text;
    assert.ok(!out.includes(SK), out);
    assert.ok(out.includes(`\\"SecretAccessKey\\":\\"${REDACTED}\\"`), out);
  });

  test('AWS 会话 token：aws_session_token= / "SessionToken" / X-Amz-Security-Token', () => {
    const tok = 'IQoJb3JpZ2luX2VjEJr//////////wEaCXVzLWVhc3QtMSJHMEUCIQD';
    assert.equal(redactText(`aws_session_token=${tok}`).text, `aws_session_token=${REDACTED}`);
    assert.equal(redactText(`{"SessionToken": "${tok}"}`).text, `{"SessionToken": "${REDACTED}"}`);
    assert.equal(redactText(`"sessionToken":"${tok}"`).text, `"sessionToken":"${REDACTED}"`);
  });

  test('Bearer：30 个字符以上才遮', () => {
    assert.equal(redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789').text, `Authorization: Bearer ${REDACTED}`);
    assert.equal(redactText('use a Bearer token here').text, 'use a Bearer token here');
    assert.equal(redactText('Bearer short123').text, 'Bearer short123');
  });

  test('私钥块：保留 BEGIN / END 行', () => {
    const key = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nabcdef==\n-----END PRIVATE KEY-----';
    assert.equal(redactText(`x\n${key}\ny`).text, `x\n-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----\ny`);
    const rsa = '-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEAz0123456789abcdefghijklmnop\\n-----END RSA PRIVATE KEY-----';
    assert.equal(redactText(rsa).text, `-----BEGIN RSA PRIVATE KEY-----${REDACTED}-----END RSA PRIVATE KEY-----`);
    /* 被截断、没有 END 的也遮 */
    const cut = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW';
    assert.equal(redactText(cut).text, `-----BEGIN OPENSSH PRIVATE KEY-----${REDACTED}`);
    /* 公钥不遮 */
    const pub = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----';
    assert.equal(redactText(pub).text, pub);
  });

  test('sk-ant- / ghp_ / github_pat_', () => {
    assert.equal(redactText('ANTHROPIC_API_KEY=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_xyz').text, `ANTHROPIC_API_KEY=sk-ant-${REDACTED}`);
    assert.equal(redactText('token ghp_1234567890abcdefghijABCDEFGHIJ123456 used').text, `token ghp_${REDACTED} used`);
    assert.equal(redactText('gho_1234567890abcdefghijABCDEFGHIJ123456').text, `gho_${REDACTED}`);
    assert.equal(redactText('github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz').text, `github_pat_${REDACTED}`);
  });

  test('预签名 URL 里的 X-Amz-Signature / X-Amz-Credential', () => {
    const url = 'https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261217%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261217T000000Z&X-Amz-Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024';
    const out = redactText(url).text;
    assert.equal(out, `https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${REDACTED}&X-Amz-Date=20261217T000000Z&X-Amz-Signature=${REDACTED}`);
  });

  test('password= / "password": / DB_PASSWORD', () => {
    assert.equal(redactText('mysql -u root password=hunter2 -h db').text, `mysql -u root password=${REDACTED} -h db`);
    assert.equal(redactText('{"password": "p@ss w0rd!"}').text, `{"password": "${REDACTED}"}`);
    assert.equal(redactText('DB_PASSWORD=s3cr3t').text, `DB_PASSWORD=${REDACTED}`);
    assert.equal(redactText("password: 'abc123'").text, `password: '${REDACTED}'`);
    assert.equal(redactText('https://x/login?user=a&password=zzz&next=1').text, `https://x/login?user=a&password=${REDACTED}&next=1`);
  });

  test('审查回归：非 ASCII 密码、点分密码、值里带另一种引号都要遮', () => {
    assert.equal(redactText('password=密码123').text, `password=${REDACTED}`);
    assert.equal(redactText('登录用 password=密码123，然后重启').text, `登录用 password=${REDACTED}，然后重启`);
    assert.equal(redactText('password=foo.bar').text, `password=${REDACTED}`);
    assert.equal(redactText('DB_PASSWORD=my.pass.word ./run').text, `DB_PASSWORD=${REDACTED} ./run`);
    assert.equal(redactText(`password="foo'bar"`).text, `password="${REDACTED}"`);
    assert.equal(redactText(`password='say "hi"'`).text, `password='${REDACTED}'`);
    assert.equal(redactText('{"password": "密码123"}').text, `{"password": "${REDACTED}"}`);
    /* 代码里的引用仍然不遮（带空格的 = 赋值） */
    assert.equal(redactText('password = self.password').text, 'password = self.password');
  });

  /* 第二轮审查：转义的同种引号、括号 / 反斜杠这类特殊字符，整个密码值都要遮住 */
  const SPECIAL: Array<[string, string]> = [
    ['password="foo\\"bar"', `password="${REDACTED}"`],
    ["password='it\\'s'", `password='${REDACTED}'`],
    ['password=abc(def', `password=${REDACTED}`],
    ['password=abc)def', `password=${REDACTED}`],
    ['password=a(b)c', `password=${REDACTED}`],
    ['password=ab\\cd', `password=${REDACTED}`],
    ['password: getPw()', `password: ${REDACTED}`],
    ['login(password=s3cr3t)', `login(password=${REDACTED})`],
    ['cmd password=\\"top\\"secret\\"', `cmd password=\\"${REDACTED}\\"secret\\"`],
  ];

  test('特殊字符的密码：消息正文里整段遮住，密码片段一个不剩', () => {
    for (const [input, want] of SPECIAL) {
      const out = redactText(input).text;
      assert.equal(out, want, input);
      for (const frag of ['bar', 's\'', 'def', 'b)c', 'cd', 'getPw', 's3cr3t', 'top']) {
        if (input.includes(frag) && !want.includes(frag)) assert.ok(!out.includes(frag), `${input} -> ${out} 还留着 ${frag}`);
      }
    }
  });

  test('特殊字符的密码：日志行（logger 走 redactString）、jsonl 记录里同样遮住', () => {
    for (const [input] of SPECIAL) {
      const line = `2026-12-17T08:00:00.000Z [INFO] [x] ${input}`;
      assert.ok(redactString(line).includes(REDACTED), line);
      assert.ok(redactFileText('main-20261217-000000.log', `${line}\n`).text.includes(REDACTED), line);
      const rec = redactFileText('transcript.jsonl', `${JSON.stringify({ id: 'm', content: input })}\n`);
      const content = JSON.parse(rec.text.trim()).content as string;
      assert.equal(content, redactText(input).text, `jsonl: ${input}`);
    }
  });

  /* 第三轮审查 ①：logger 把对象 JSON.stringify 后再脱敏 —— 外层结束引号和密码内部转义引号要分清 */
  test('JSON.stringify 过的日志：密码内部的转义引号不让匹配提前结束，后半段消失', () => {
    const cases = [
      { cmd: 'password="foo\\"bar"' },
      { cmd: "password='it\\'sbar'" },
      { nested: JSON.stringify({ cmd: 'password="foo\\"bar"' }) },
      { cmd: 'run --password="a\\"b\\"bar" now' },
    ];
    for (const obj of cases) {
      const line = `2026-12-17T08:00:00.000Z [INFO] [tool] call :: ${JSON.stringify(obj)}`;
      const out = redactString(line);
      assert.ok(out.includes(REDACTED), out);
      assert.ok(!out.includes('bar'), `还留着 bar：${out}`);
      /* 外层 JSON 没被弄坏：去掉前缀还能解析 */
      JSON.parse(out.slice(out.indexOf(':: ') + 3));
      assert.ok(!redactFileText('main-20261217-000000.log', `${line}\n`).text.includes('bar'));
    }
    /* 再遮一遍不变 */
    const once = redactString(JSON.stringify({ cmd: 'password="foo\\"bar"' }));
    assert.equal(redactString(once), once);
  });

  /* 第三轮审查 ②：占位符要整段符合格式才放行，不能按首字符 */
  test('以 * $ % ( 开头的真密码要遮；整段是占位 / 环境变量引用的不遮', () => {
    for (const v of ['*strong123', '$ecret123', '$3cr3t', '%abc123', '(paren)pw', '{curly}pw', '[sq]pw', '<lt>pw', '${notclosed', '%PATH']) {
      const out = redactText(`password=${v}`).text;
      assert.equal(out.startsWith(`password=${REDACTED}`), true, `${v} -> ${out}`);
      assert.ok(!out.includes(v.replace(/^[^A-Za-z0-9]+/, '').slice(0, 4)), `${v} -> ${out}`);
    }
    for (const v of ['${DB_PASSWORD}', '$DB_PASSWORD', '%DB_PASSWORD%', '{{password}}', '***']) {
      assert.equal(redactText(`password=${v}`).text, `password=${v}`, v);
    }
  });

  test('代码赋值（两边带空格的 =）里的调用 / 引用照旧不遮', () => {
    for (const s of ['password = getPassword()', 'password = os.environ["DB"]', 'const password = cfg.secret.value;']) {
      assert.equal(redactText(s).text, s, s);
    }
  });

  test('JWT：三段 base64url，够长才遮', () => {
    assert.equal(redactText(`token=${JWT}`).text, `token=eyJ${REDACTED}`);
    assert.equal(redactText('eyJhbGci.eyJzdWIi.abc').text, 'eyJhbGci.eyJzdWIi.abc');
  });

  test('遮过的再遮一遍不变（幂等），也不再计数', () => {
    const once = redactText(`a ${AK} aws_secret_access_key=${SK} Bearer ${'x'.repeat(40)} ghp_${'a'.repeat(36)} ${JWT} -----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY----- password=abc`).text;
    const twice = redactText(once);
    assert.equal(twice.text, once);
    assert.equal(twice.hits.length, 0);
  });
});

describe('误伤：这些不许被遮', () => {
  const keep = [
    'commit 3f786850e387550fdab836ed7e6dc881de23001b',
    'git sha 9fceb02 / 9fceb02d0ae598e95dc970b74767f19372d61af8',
    'uuid 123e4567-e89b-12d3-a456-426614174000',
    'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'session s_1789108828319_ors3tj and user_1789108828319_ors3tj, msg_abcdef123',
    'cliSessionId 0a1b2c3d-4e5f-6789-abcd-ef0123456789',
    'The quick brown fox jumps over the lazy dog, and the conversation continues for a long while about passwords in general.',
    'Supercalifragilisticexpialidociousantidisestablishmentarianism',
    'interface Login { password: string; token?: string }',
    'const password = getPassword(); password = os.environ["DB"]',
    'base64 SGVsbG8gV29ybGQhIFRoaXMgaXMgYSBsb25nIGJhc2U2NCBzdHJpbmcgdGhhdCBpcyBub3QgYSBzZWNyZXQ=',
    'path C:\\Users\\me\\.kirolex\\sessions\\s_1789108828319_ors3tj\\transcript.jsonl',
    'AKIA is the prefix of an access key id',
  ];
  for (const s of keep) {
    test(s.slice(0, 50), () => {
      const r = redactText(s);
      assert.equal(r.text, s);
      assert.equal(r.hits.length, 0);
    });
  }
});

describe('规则可配置', () => {
  test('关掉某条规则就不遮那一类', () => {
    assert.ok(REDACT_RULE_IDS.includes('jwt'));
    assert.equal(redactText(JWT, { disabled: ['jwt'] }).text, JWT);
    assert.notEqual(redactText(JWT).text, JWT);
  });
});

describe('结构化记录', () => {
  test('redactDeep：按键名遮值、递归、不改原对象、id 不动', () => {
    const msg = {
      id: 'msg_1', role: 'assistant', content: `found ${AK}`, ts: 1,
      toolCalls: [{ id: 'tc_1', title: 'aws', rawInput: { password: 'hunter2', cmd: 'ls' }, output: `aws_secret_access_key=${SK}` }],
    };
    const snapshot = JSON.stringify(msg);
    const r = redactDeep(msg);
    assert.equal(JSON.stringify(msg), snapshot, '原对象不能被改（这一轮发给引擎 / 显示的是原值）');
    const v = r.value as typeof msg;
    assert.equal(v.id, 'msg_1');
    assert.equal(v.content, `found AKIA…MPLE${REDACTED}`);
    assert.equal(v.toolCalls[0].rawInput.password, REDACTED);
    assert.equal(v.toolCalls[0].rawInput.cmd, 'ls');
    assert.equal(v.toolCalls[0].output, `aws_secret_access_key=${REDACTED}`);
    assert.equal(r.hits.length, 3);
  });

  test('redactDeep：没有凭证 → 原样返回同一个对象', () => {
    const msg = { id: 'a', content: 'hello', list: [1, 2, { x: 'y' }] };
    assert.equal(redactDeep(msg).value, msg);
  });

  test('redactRecordLine：transcript 一行（工具输出含 AKIA）落盘已遮，发给引擎的那份原文不变', () => {
    const toEngine = { id: 'msg_x', role: 'assistant', content: 'done', toolCalls: [{ id: 't', output: `AccessKeyId: ${AK}\nSecretAccessKey: ${SK}` }] };
    const line = redactRecordLine(toEngine);
    assert.ok(!line.includes(AK) && !line.includes(SK), line);
    assert.equal(JSON.parse(line).id, 'msg_x');
    assert.ok(toEngine.toolCalls[0].output.includes(AK), '传进来的对象（引擎拿到的原文）不被改');
    /* 没有凭证的行和 JSON.stringify 一模一样（不改变同步看到的内容） */
    const plain = { id: 'm', content: 'hi' };
    assert.equal(redactRecordLine(plain), JSON.stringify(plain));
  });

  test('redactJsonLine：只改有凭证的行，其他行逐字节不动', () => {
    const plain = '{"id":"a","content":"x","n":1.0}';
    assert.equal(redactJsonLine(plain).text, plain);
    const hot = JSON.stringify({ id: 'b', content: `k=${AK}` });
    const r = redactJsonLine(hot);
    assert.equal(r.hits.length, 1);
    assert.equal(JSON.parse(r.text).id, 'b');
    /* 解析不了的行按文本遮 */
    assert.equal(redactJsonLine(`not json ${AK}`).text, `not json AKIA…MPLE${REDACTED}`);
  });

  test('redactFileText：jsonl 逐行、json 整份、其他按文本', () => {
    const jsonl = `${JSON.stringify({ id: 'a', c: 'x' })}\n${JSON.stringify({ id: 'b', c: AK })}\n`;
    const r = redactFileText('transcript.jsonl', jsonl);
    assert.equal(r.hits.length, 1);
    assert.equal(r.text.split('\n')[0], JSON.stringify({ id: 'a', c: 'x' }));
    assert.ok(r.text.endsWith('\n'));
    const j = redactFileText('meta.json', JSON.stringify({ error: `bad ${AK}` }, null, 2));
    assert.equal(JSON.parse(j.text).error, `bad AKIA…MPLE${REDACTED}`);
    assert.equal(redactFileText('main.log', `x ${AK}`).text, `x AKIA…MPLE${REDACTED}`);
    const clean = '{"a":1}';
    assert.equal(redactFileText('x.json', clean).text, clean);
  });

  test('findSecrets：记忆对话框的「这条像凭证」提示用', () => {
    assert.deepEqual(findSecrets('nothing here').length, 0);
    const f = findSecrets(`my key ${AK}\npassword=abc`);
    assert.deepEqual(f.map((h) => h.rule).sort(), ['aws-access-key-id', 'password']);
  });
});
