#!/usr/bin/env node
'use strict';

/**
 * 每日提醒总入口：每天 06:00（北京时间）跑一次，先推答案，再查激活码。
 *
 * - 答题：抓取并推送当天答案；.state/answer.json 记录已推日期，手动重跑不会重复
 * - 激活码：拉取第一页，只有 id 大于 .state/activation.json 里的 lastId 才推送
 *
 * 用法：
 *   node notify.js             正常跑
 *   node notify.js --dry-run   只打印，不推送、不写状态
 *   node notify.js --force     无视 06:00 时间闸门（当天未推过才会推，手动测试用）
 */

const fs = require('fs');
const path = require('path');
const code = require('./notify-code');
const answer = require('./notify-answer');

const STATE_DIR = path.join(__dirname, '.state');
const ANSWER_STATE = path.join(STATE_DIR, 'answer.json');
const ANSWER_HOUR = 6; // 北京时间

/** 北京时间日期与小时（UTC+8，无夏令时） */
function cstNow(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return { date: t.toISOString().slice(0, 10), hour: t.getUTCHours() };
}

function readAnswerDate() {
  let raw;
  try {
    raw = fs.readFileSync(ANSWER_STATE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, '')).date || null;
  } catch {
    throw new Error(`状态文件损坏，请检查 ${ANSWER_STATE}`);
  }
}

function writeAnswerDate(date) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(
    ANSWER_STATE,
    JSON.stringify({ date, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8'
  );
}

async function run({ dryRun = false, force = false } = {}) {
  const now = cstNow();
  let failed = false;

  // 1) 答题：一天一条
  let answerDate = null;
  try {
    answerDate = readAnswerDate();
  } catch (e) {
    console.error(`[ERROR] ${e.message}`);
    failed = true;
  }

  if (answerDate === now.date) {
    console.log(`[INFO] 今天（${now.date}）的答案已推送过，跳过`);
  } else if (!force && now.hour < ANSWER_HOUR) {
    console.log(`[INFO] 北京时间 ${now.hour} 点，未到 ${ANSWER_HOUR}:00，跳过答题`);
  } else {
    try {
      const ok = await answer.run({ dryRun });
      if (ok) {
        if (!dryRun) writeAnswerDate(now.date);
      } else {
        console.warn('[WARN] 答案未就绪，可稍后手动重跑');
      }
    } catch (e) {
      console.error(`[ERROR] 答题推送失败：${e.message}`);
      failed = true;
    }
  }

  // 2) 激活码：每次运行都查（每天只跑一次，有新码才推）
  try {
    await code.run({ dryRun });
  } catch (e) {
    console.error(`[ERROR] 激活码推送失败：${e.message}`);
    failed = true;
  }

  if (failed) process.exitCode = 1;
}

module.exports = { run, cstNow, readAnswerDate, writeAnswerDate };

if (require.main === module) {
  run({
    dryRun: process.argv.includes('--dry-run'),
    force: process.argv.includes('--force'),
  }).catch((e) => {
    console.error(`[ERROR] ${e.message}`);
    process.exitCode = 1;
  });
}
