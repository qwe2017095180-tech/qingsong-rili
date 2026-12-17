import assert from 'node:assert/strict';
import test from 'node:test';
import { getExtractStrengthProfile, normalizeExtractStrength } from '../lib/extract-strength.mjs';
import { DEFAULT_THEME_COLOR, normalizeThemeColor } from '../lib/theme-color.mjs';
import { isInformative, messagesToText, splitMessageBatch, stripHeader } from '../lib/wechat.mjs';
import { organizeWithModel } from '../lib/workbuddy-model.mjs';
import { ModelOutputLengthError } from '../lib/model-openai.mjs';

const levels = ['concise', 'standard', 'detailed', 'thorough'];
const chat = (name, ...contents) => ({
  name,
  messages: contents.map((content) => ({ content, time: '09:00' })),
});

test('extraction settings default safely and raise recall, budgets and deduplication thresholds', () => {
  for (const invalid of [undefined, null, false, 'STANDARD', '__proto__', 'unknown', ['thorough']]) {
    assert.equal(normalizeExtractStrength(invalid), 'standard');
    assert.equal(getExtractStrengthProfile(invalid), getExtractStrengthProfile('standard'));
  }
  const profiles = levels.map((level) => {
    assert.equal(normalizeExtractStrength(level), level);
    return getExtractStrengthProfile(level);
  });
  for (const key of ['dedupePrefixLen', 'maxCharsPerMessage', 'maxCharsPerGroup', 'totalCharBudget',
    'maxTokens', 'titleSimThreshold', 'maxItems', 'maxPasteItems']) {
    assert.ok(profiles.every((p, i) => i === 0 || p[key] > profiles[i - 1][key]), key);
  }
  assert.equal(profiles[2].minLimitPerGroup, 600);
  assert.equal(profiles[3].minLimitPerGroup, 1000);
});

test('notice topics survive greeting removal and higher settings keep attribution', () => {
  const notice = '关于下学期选课的通知：请于周五前登录教务系统';
  assert.equal(stripHeader(`[引用消息] @所有人 各位同学：通知：${notice}`), notice);
  assert.equal(stripHeader('【选课】请于周五前登录教务系统'), '【选课】请于周五前登录教务系统');
  const original = `[引用消息] @所有人 各位同学：${notice}`;
  assert.equal(stripHeader(original, { preserveHeader: true }), original);
});

test('filters short announcements and media according to the selected strength', () => {
  assert.equal(isInformative('明天开始选课'), true);
  assert.equal(isInformative('@所有人 请签到'), true);
  assert.equal(isInformative('@所有人：请签到'), true);
  assert.equal(isInformative('务必带好学生证', { mode: 'concise' }), true);
  assert.equal(isInformative('务必带好学生证'), true);
  assert.equal(isInformative('开始报名', { mode: 'concise' }), false);
  assert.equal(isInformative('开始报名', { mode: 'standard' }), true);
  assert.equal(isInformative('教室安排.pdf'), false);
  assert.equal(isInformative('教室安排.pdf', { mode: 'detailed' }), true);
  assert.equal(isInformative('[链接分享]'), false);
  assert.equal(isInformative('[链接分享]', { mode: 'thorough' }), true);
  assert.equal(isInformative('别迟', { mode: 'detailed' }), false);
  assert.equal(isInformative('别迟', { mode: 'thorough' }), true);
  for (const mode of levels) {
    for (const message of ['收到！', '谢谢', '+1', '哈哈', '🙌🏻', '[表情]', '@所有人：', '@张同学']) {
      assert.equal(isInformative(message, { mode }), false, `${mode} ${message}`);
    }
  }
});

test('same-template messages keep their distinct endings and long messages follow the selected limit', () => {
  const prefix = '关于本学期选课的通知：请各位同学登录教务系统仔细检查个人信息后，根据所选专业，在规定时间内完成相关手续。';
  const first = prefix + '周三为第一轮选课。';
  const second = prefix + '周四为第二轮选课。';
  const padded = '请核对以下要求并按时提交。'.repeat(18);
  const distinctMiddle = ['课堂实训甲组', '课堂实训乙组'].map((stage) => prefix + padded + stage + padded);
  for (const extractStrength of levels.slice(1)) {
    const packed = messagesToText([chat('教务群', first, first, second)], { extractStrength });
    assert.equal(packed.kept, 2);
    assert.match(packed.text, /第一轮选课/);
    assert.match(packed.text, /第二轮选课/);
    assert.equal(messagesToText([chat('教务群', ...distinctMiddle)], { extractStrength }).kept, 2);
  }
  const body = '请于周五前提交报名材料。' + '需要核对的信息。'.repeat(300) + '入口在教务平台。';
  for (const extractStrength of levels) {
    const { text } = messagesToText([chat('教务群', body)], { extractStrength });
    assert.equal(text.split('[09:00] ')[1].trim().length, getExtractStrengthProfile(extractStrength).maxCharsPerMessage);
    assert.match(text, /….+入口在教务平台。\n$/);
  }
});

test('truncated-response retry splits keep every message with its source label', () => {
  const one = chat('甲群', '明天开始选课', '请按时签到', '今天提交作业');
  const two = chat('乙群', '今天报名', '明天考试', '请于周五填表');
  const { text } = messagesToText([one, two]);
  const [first, second] = splitMessageBatch(text);
  assert.equal(first + second, text);
  assert.match(first, /群：甲群/);
  assert.match(second, /群：乙群/);
  const singleGroup = messagesToText([one]).text;
  const parts = splitMessageBatch(singleGroup);
  assert.ok(parts.every((part) => part.includes('群：甲群')));
  assert.equal(parts.join('').match(/\[09:00\]/g).length, 3);
});

test('stronger modes fairly budget groups and split large groups on message boundaries', () => {
  const large = (name) => chat(name, ...Array.from({ length: 22 }, (_, i) =>
    `提醒 ${i}，请核对${'课程安排与材料。'.repeat(240)}，结束。`));
  const chats = ['一群', '二群', '三群', '四群', '五群', '六群'].map(large);
  chats.push(chat('最后的群', '明天开始选课'));
  for (const extractStrength of ['detailed', 'thorough']) {
    const profile = getExtractStrengthProfile(extractStrength);
    const packed = messagesToText(chats, { extractStrength });
    assert.ok(packed.text.length <= profile.totalCharBudget);
    assert.ok(packed.batches.length > 1);
    assert.ok(packed.batches.every((batch) => batch.length <= profile.maxCharsPerBatch));
    assert.equal(packed.batches.join('').match(/\[09:00\]/g).length, packed.kept);
    assert.equal(packed.kept + packed.dropped, 133);
    assert.ok(packed.overBudget > 0);
    assert.match(packed.batches.at(-1), /最后的群.*\n\[09:00\] 明天开始选课/);
  }
  const { batches } = messagesToText([large('单个大群')], { extractStrength: 'thorough' });
  assert.equal(batches.length, 2);
  assert.ok(batches.every((batch) => batch.includes('群：单个大群')));
});

test('paste and chat model calls use the requested recall and generation limits', async () => {
  for (const extractStrength of levels) {
    const profile = getExtractStrengthProfile(extractStrength);
    const todo = extractStrength === 'thorough';
    const items = await organizeWithModel({
      chatText: '关于下学期选课的通知',
      hours: todo ? 0 : 24,
      todo,
      settings: { aiProvider: 'deepseek', apiKey: 'test-key', extractStrength },
      fetchImpl: async (url, options) => {
        const body = JSON.parse(options.body);
        const prompt = body.messages.at(-1).content;
        assert.equal(body.max_tokens, profile.maxTokens);
        assert.equal(body.temperature, profile.temperature);
        assert.ok(prompt.includes(profile.promptGuidance));
        assert.ok(prompt.includes(`最多 ${todo ? profile.maxPasteItems : profile.maxItems} 条`));
        return Response.json({ choices: [{ message: { content: '{"items":[{"title":"选课"}]}' } }] });
      },
    });
    assert.equal(items[0].title, '选课');
    assert.equal(items[0].status, todo ? 'todo' : undefined);
  }
});

test('OpenAI reasoning models use their own output limit parameter', async () => {
  await organizeWithModel({
    extractStrength: 'thorough',
    settings: { aiProvider: 'openai', apiModel: 'o3', apiKey: 'test-key' },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.max_completion_tokens, getExtractStrengthProfile('thorough').maxTokens);
      assert.equal(body.max_tokens, undefined);
      assert.equal(body.temperature, undefined);
      assert.equal(body.response_format, undefined);
      return Response.json({ choices: [{ message: { content: '{"items":[]}' } }] });
    },
  });
});

test('reports truncated model responses before parsing partial JSON', async () => {
  await assert.rejects(organizeWithModel({
    settings: { aiProvider: 'deepseek', apiKey: 'test-key' },
    fetchImpl: async () => Response.json({
      choices: [{ finish_reason: 'length', message: { content: '{"items":[' } }],
    }),
  }), ModelOutputLengthError);
});

test('theme colors are six-digit hex and normalize to lowercase', () => {
  assert.equal(normalizeThemeColor('#F5E663'), '#f5e663');
  assert.equal(normalizeThemeColor('#000000'), '#000000');
  for (const invalid of [null, {}, '#fff', '#12345678', 'f5e663', '#zz0000', ' #3b87d6', '#F5E663\n']) {
    assert.equal(normalizeThemeColor(invalid), DEFAULT_THEME_COLOR);
  }
});
