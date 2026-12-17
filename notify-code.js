#!/usr/bin/env node
'use strict';

/**
 * 三国杀激活码「新条目」推送
 *
 * 页面：https://box.ktuy.cn/pages/code/index
 * 接口：GET https://service.sgs.qch86.top/activation/code/{page}
 *       返回 { code:200, data:[{ id, content, createTime }] }，按 id 倒序，每页 20 条
 *
 * 判定「新」：接口里的 id 大于状态文件记录的 lastId（id 单调递增）。
 * 状态文件：.state/activation.json，形如 {"lastId": 669}
 *   - 首次运行（没有状态文件）：只建立基线，不推送历史条目；
 *   - 推送成功后才写状态，推送失败下次会重试，不会漏码；
 *   - 由 .github/workflows/daily-run.yml 的 notify job 自动提交状态。
 *
 * 用法：
 *   node notify-code.js             抓取并推送新码
 *   node notify-code.js --dry-run   只打印，不推送、不写状态
 */

const fs = require('fs');
const path = require('path');
const { send } = require('./lib/push');

const SITE = 'https://box.ktuy.cn/pages/code/index';
const API_BASE = 'https://service.sgs.qch86.top/activation/code';
const STATE_FILE = path.join(__dirname, '.state', 'activation.json');
const TIMEOUT_MS = 15000;
const PAGE_SIZE = 20;
const MAX_PAGES = 5;

/** 页面 JS 里带的签名头：hex(17 * (now + 15s))，服务端不强校验，带上更稳 */
function signHeader() {
  return (17 * (Date.now() + 15000)).toString(16);
}

async function fetchPage(page) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${API_BASE}/${page}`, {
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
      if (json.code !== 200 || !Array.isArray(json.data)) {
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

/** 只要整页都是新码，就继续翻页，避免长时间没跑时漏掉中间条目 */
async function collectNew(firstPage, lastId) {
  const pages = [firstPage];
  while (pages.length < MAX_PAGES) {
    const last = pages[pages.length - 1];
    if (last.length < PAGE_SIZE || last.some((it) => it.id <= lastId)) break;
    pages.push(await fetchPage(pages.length + 1));
  }
  return pages
    .flat()
    .filter((it) => it.id > lastId)
    .sort((a, b) => a.id - b.id);
}

function readState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (e) {
    // 只有「文件不存在」才当作首次运行；其他 IO 错误应当报错，不能假装没状态
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  let s;
  try {
    s = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`状态文件损坏，请检查 ${STATE_FILE}`);
  }
  if (!Number.isInteger(s.lastId)) {
    throw new Error(`状态文件缺少整数 lastId：${STATE_FILE}`);
  }
  return s;
}

function writeState(lastId) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify({ lastId, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8'
  );
}

function brief(text, max = 14) {
  const s = String(text).trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function buildMessage(fresh) {
  // 同 notify-answer.js：微信卡片只有标题直接可见，把码本身放标题里
  const latest = fresh[fresh.length - 1];
  if (fresh.length === 1) {
    return {
      title: `新激活码：${brief(latest.content)}`,
      body: `激活码：${latest.content}\n时间：${latest.createTime}\n\n查看全部：${SITE}`,
    };
  }
  const lines = fresh.map((it, i) => `${i + 1}. ${it.content}（${it.createTime}）`);
  return {
    title: `新激活码 ${fresh.length} 条，最新：${brief(latest.content)}`,
    body: `最新：${latest.content}\n\n${lines.join('\n')}\n\n查看全部：${SITE}`,
  };
}

async function run({ dryRun = false } = {}) {
  const firstPage = await fetchPage(1);
  if (firstPage.length === 0) {
    console.log('[INFO] 接口返回空列表，跳过');
    return;
  }
  const maxId = Math.max(...firstPage.map((it) => it.id));

  const state = readState();
  if (!state) {
    console.log(`[INFO] 首次运行，建立基线 lastId=${maxId}，不推送历史条目`);
    if (!dryRun) writeState(maxId);
    return;
  }

  if (maxId <= state.lastId) {
    console.log(`[INFO] 没有新激活码（lastId=${state.lastId}，最新=${maxId}）`);
    return;
  }

  const fresh = await collectNew(firstPage, state.lastId);
  const msg = buildMessage(fresh);
  console.log(`[INFO] ${msg.title}\n${msg.body}`);

  if (dryRun) {
    console.log('[INFO] --dry-run，不推送、不写状态');
    return;
  }

  await send(msg.title, msg.body);
  writeState(maxId);
  console.log(`[INFO] 状态已更新 lastId=${maxId}`);
}

module.exports = { run, buildMessage, collectNew, readState, writeState };

if (require.main === module) {
  run({ dryRun: process.argv.includes('--dry-run') }).catch((e) => {
    console.error(`[ERROR] ${e.message}`);
    process.exitCode = 1;
  });
}
