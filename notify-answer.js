#!/usr/bin/env node
'use strict';

/**
 * 三国杀服务号「每日答题」答案通知
 *
 * 只做「抓答案 + 推送提醒」，不做任何自动回复，微信账号零风险。
 * 数据源页面：https://box.ktuy.cn/pages/answer/index
 * 实际接口：  GET https://service.sgs.qch86.top/answer/today
 *            返回 { code:200, data:{ question, answer, updateDate, updateTime } }
 *
 * 推送渠道（任选其一，用环境变量配置；配了多个就都推）：
 *   SERVERCHAN_KEY                Server酱·Turbo（微信直接收，免费 5 条/天，推荐）
 *   PUSHPLUS_TOKEN                pushplus.plus（微信直接收，需付费实名）
 *   WXPUSHER_SPT                  WxPusher 极简推送（只投递到 WxPusher App，不进微信）
 *   WXPUSHER_TOKEN + WXPUSHER_UID WxPusher 应用模式
 *   WECOM_WEBHOOK                 企业微信群机器人（企业微信收，可开微信插件同步）
 *
 * 用法：
 *   node notify-answer.js             抓取并推送
 *   node notify-answer.js --dry-run   只打印，不推送
 */

const { send } = require('./lib/push');

const SITE = 'https://box.ktuy.cn/pages/answer/index';
const API = 'https://service.sgs.qch86.top/answer/today';
const TIMEOUT_MS = 15000;

/** 北京时间日期 YYYY-MM-DD（中国无夏令时，直接 +8h 即可） */
function shanghaiDate(d = new Date()) {
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 页面 JS 里带的签名头：hex(17 * (now + 15s))，目前服务端并不强校验，带上更稳 */
function signHeader() {
  return (17 * (Date.now() + 15000)).toString(16);
}

async function fetchAnswer() {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(API, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 ' +
            '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003128) NetType/WIFI Language/zh_CN',
          Referer: SITE,
          Origin: 'https://box.ktuy.cn',
          Sign: signHeader(),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.code !== 200 || !json.data) {
        throw new Error(`接口返回异常: ${JSON.stringify(json).slice(0, 200)}`);
      }
      return json.data;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw lastErr;
}

/** 去掉题干末尾的「作者 xxx」行，并把答案字母映射成选项全文 */
function buildMessage(data) {
  const today = shanghaiDate();
  const question = String(data.question || '')
    .replace(/\r/g, '')
    .replace(/\n?作者[^\n]*$/, '')
    .trim();

  let answer = String(data.answer || '').trim();
  if (/^[A-Da-d]$/.test(answer)) {
    const letter = answer.toUpperCase();
    const m = question.match(new RegExp('(?:^|\\n)\\s*' + letter + '[.．、]\\s*([^\\n]+)'));
    if (m) answer = `${letter}. ${m[1].trim()}`;
  }

  if (data.updateDate !== today) {
    return {
      ok: false,
      title: `答题 ${today.slice(5)}：答案站未更新`,
      body:
        `答案站还没更新到今天的题。\n` +
        `最新：${data.updateDate} ${data.updateTime || ''}\n` +
        `请手动查看：${SITE}`,
    };
  }

  // 微信服务号模板消息是卡片形式，只有标题能直接在会话列表看到，
  // 所以把「答案」放进标题；正文第一行也放答案，卡片摘要若显示正文首行同样能看到。
  return {
    ok: true,
    title: `答题 ${today.slice(5)} 答案：${answer}`,
    body: `答案：${answer}\n\n题目：\n${question}`,
  };
}

/* ---------------- 入口 ---------------- */

/**
 * 抓取并推送今天的答案。
 * @returns {Promise<boolean>} true=已推送或 dry-run 成功；false=答案站还没更新/抓取失败，调用方应稍后重试
 */
async function run({ dryRun = false } = {}) {
  let msg;
  try {
    const data = await fetchAnswer();
    msg = buildMessage(data);
  } catch (e) {
    msg = {
      ok: false,
      title: `答题 ${shanghaiDate().slice(5)}：抓取失败`,
      body: `抓取失败：${e.message}\n请手动查看：${SITE}`,
    };
  }

  console.log(`[INFO] ${msg.title}\n${msg.body}`);

  if (!msg.ok) {
    console.warn('[WARN] 答案暂不可用，本次不推送，稍后重试');
    return false;
  }
  if (dryRun) {
    console.log('[INFO] --dry-run，不推送');
    return true;
  }

  await send(msg.title, msg.body);
  return true;
}

module.exports = { run, buildMessage, fetchAnswer, shanghaiDate };

if (require.main === module) {
  run({ dryRun: process.argv.includes('--dry-run') }).catch((e) => {
    console.error(`[ERROR] ${e.message}`);
    process.exitCode = 1;
  });
}
