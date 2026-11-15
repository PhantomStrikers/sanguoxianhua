
/**
 * 小程序：三国咸话
 * 变量名：SGS_TOKENS
 * 变量值：格式为 备注+++token+++clientId(+++appToken)
 *   - appToken 必填（想跑答题的话）：答题页是 APP 的 SSR 页面，只认 APP 端 RS256 token，
 *     小程序 token 拿不到题目（实测：同样请求换 APP token 立刻出题）。
 *   - 取法：在仓库根目录执行
 *       powershell -ExecutionPolicy Bypass -File tools/get-app-token.ps1
 *     （需要 MuMu 模拟器里装着、登录着三国咸话 APP）
 *   - 有效期约 48 小时，过期后答题会提示"APP token 已过期"，重跑上面脚本更新 Secret 即可。
 *   - 不填也能跑，只是答题那步会被跳过并给出提示，不影响其他任务。
 * 示例（使用您抓包中的数据）：
 * 我的账号+++eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJleHAiOjE3ODkzNDMxMTksImlhdCI6MTc4Njc1MTExOSwiaXNzIjoiY210LXByb2plY3QiLCJqdGkiOiIxMmE4MzI4YS1hODk5LTRlYjQtYWI1Ny0xNTAxY2MyNGEzOGYiLCJuYmYiOjE3ODY3NTExMTksInBydiI6InIyb2o4Yzg1eG82dWF2Y253bG5venZzNmR2MGp1bmZqZzJmdTBuaWFpb3B6bW5pbyIsInN1YiI6IjU4NTg3OSJ9.GhqyT-XVC_FV_TYT2AiowcmepH6T4KE5NJo27_Jc7T4+++f6ec8ffe-3f4c-43e1-8d24-9021af8c6886
 *
 * 答题（笔墨演武）相关开关：
 *   SGS_QUIZ=0            关闭答题（默认开启）
 *   SGS_QUIZ_TEST_N=9     测试模式：只答 9 题、不提交，用于反复验证（不产生成绩）
 *   SGS_QUIZ_ROUNDS=1     每次运行打几轮（1 轮 = 10 题，每天最多 5 轮）
 *   SGS_QUIZ_DAILY=1      每天最多打几轮（一天跑多次时，后面的运行自动跳过答题）
 *   SGS_QUIZ_CACHE=0      关闭当天题目缓存（默认开启，缓存可避免重复消耗挑战次数）
 *   SGS_GUILD=0           关闭公会每日任务领取（默认开启，放在流程最后执行）
 *   SGS_COMMENT=0         关闭每日评论（默认开启，放在每日任务最前面执行）
 *   SGS_COMMENT_TEXT=666  评论内容
 *   SGS_COMMENT_FORCE=1   忽略"今天已评论"的记录，强制再发一次
 *   SGS_COIN=0            关闭「赚社区币-每日赚币」领取（默认开启，放在流程最后一步）
 */

const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 通知模块（兼容 sendNotify/notify）
let notify = {};
try { notify = require('./sendNotify'); } catch (e) {
  try { notify = require('./notify'); } catch (e2) { console.log('未找到推送模块'); }
}

// ========= 配置 =========
const ENV_NAME = process.env.SGS_TOKENS || 'SGS_TOKENS'
const DEFAULT_CLIENT_ID = 'f6ec8ffe-3f4c-43e1-8d24-9021af8c6886';

const CONFIG = {
  APP_NAME: '三国杀',
  BASE_URL: 'https://api-xh.sanguosha.cn',
  FORUM_URL: 'https://wxforum.sanguosha.cn',
  APP_ID: 'wxd67100c9bcf72279',
  APP_VERSION: '7.2.0',
  APP_CODE: '2',
  GAME_ID: '2',

  TASK_STATUS: { NOT_STARTED: -1, IN_PROGRESS: 0, COMPLETED: 1, REWARD_CLAIMED: 2 },

  EFFECTIVE_PARAMS: {
    VIEW_TASK: { channelId: 2, operationType: 1, operateType: 1 },
    SHARE_TASK: { operateType: 2 }
  },

  KEY_TASKS: { LIKE_10: 1001, VIEW_3: 1003, SHARE_1: 1004 },

  // ===== 答题英雄（笔墨演武）=====
  // 题目由服务端直出在 H5 答题页里（含正确答案序号），提交接口只收一个 answers 数组。
  QUIZ: {
    ENABLED: (process.env.SGS_QUIZ ?? '1') !== '0',
    // 每日最多挑战次数；脚本每次运行默认只打 1 轮（1 轮 = 10 题），够完成每日答题
    MAX_ROUNDS: Math.max(1, Number(process.env.SGS_QUIZ_ROUNDS || 1)),
    // 每天最多打几轮：一天跑多次时，后面的运行会自动跳过（按服务端 today_times 判断）
    DAILY_ROUNDS: Math.max(1, Number(process.env.SGS_QUIZ_DAILY || 1)),
    DAILY_LIMIT: 5,
    // 测试模式：只答 N 题、不提交（不产生成绩），用于反复验证解析与答题逻辑
    TEST_ANSWER_COUNT: Number(process.env.SGS_QUIZ_TEST_N || 0),
    // 复用当天已抓到的题目，避免重复消耗挑战次数
    USE_CACHE: (process.env.SGS_QUIZ_CACHE ?? '1') !== '0',
    CACHE_FILE: path.join(__dirname, '.quiz-cache.json'),

    H5_URL: 'https://xh.sanguosha.cn/h5/game/bmyw/battle',
    INFO_PATH: '/sgxh/go/api/brainstorm/v1/getQaInfo',
    SUBMIT_PATH: '/sgxh/go/api/brainstorm/v1/submitQa',
    BONUS_PATH: '/sgxh/go/api/brainstorm/v1/getQaBonus',
    AES_KEY: 'fQfFvSi5AF!w2icahmkwqH77#B4WOo3K'
  },

  // ===== 公会每日任务 =====
  GUILD: {
    ENABLED: (process.env.SGS_GUILD ?? '1') !== '0',
    DAILY_PATH: '/user/guild/dailyTask',   // 每日任务列表
    BONUS_PATH: '/user/guild/getTaskBonus', // 领取（GET + taskId/type）
    DAILY_TYPE: 1,                          // 1=每日任务 2=集体任务
    STATUS_CLAIMABLE: 1,                    // 可领取
    STATUS_CLAIMED: 2                       // 已领取
  },

  // ===== 每日评论（首页帖子下发表一句）=====
  COMMENT: {
    ENABLED: (process.env.SGS_COMMENT ?? '1') !== '0',
    TEXT: process.env.SGS_COMMENT_TEXT || '666',
    // 每天只发一次：用本地记录做幂等，避免一天跑多次脚本时重复刷评论
    ONCE_PER_DAY: (process.env.SGS_COMMENT_FORCE ?? '0') !== '1',
    CACHE_FILE: path.join(__dirname, '.comment-cache.json')
  },

  // ===== 赚社区币 · 每日赚币 =====
  COIN: {
    ENABLED: (process.env.SGS_COIN ?? '1') !== '0',
    LIST_PATH: '/task/app-task-v2/taskList',   // 分组任务列表
    CLAIM_PATH: '/task/app-task-v2/getReward', // POST { taskProgressId }
    CLAZZ: 1,                                   // 1=每日赚币
    STATUS_CLAIMABLE: 1,
    STATUS_CLAIMED: 2
  },

  // ===== 签到福利 · 热力奖励（热力横幅）=====
  HEAT: {
    ENABLED: (process.env.SGS_HEAT ?? '1') !== '0',
    PROGRESS_PATH: '/task/heatValue/progress',
    CLAIM_PATH: '/task/heatValue/rewardReceive',  // POST { id }
    MAX_CLAIMS: 50,                                // 单次最多领多少个，防止异常数据刷屏
    REWARD_TYPE_COIN: 1                            // 1=咸豆 2=游戏内道具（需要绑定游戏角色）
  },

  REQUEST_TIMEOUT: 20000,
  REQUEST_INTERVAL: 2000,
  ACCOUNT_INTERVAL: 3000,

  // 重试策略
  MAX_RETRIES: 3,
  RETRY_BASE_DELAY: 800 // ms
};

let allResults = [];

// ========= 日志 =========
function now() { return new Date().toISOString().replace('T', ' ').split('.')[0]; }
function log(type, message, accountName = '系统') {
  const prefix = { info: '[INFO]', success: '[SUCCESS]', warning: '[WARNING]', error: '[ERROR]' }[type] || '[INFO]';
  const line = `${prefix} ${now()} ${accountName} - ${message}`;
  console.log(line);
  allResults.push(line);
}

// ========= 工具：重试与等待 =========
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 打乱帖子顺序：避免每天都在同一批帖子上刷同样的动作
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function retryable(fn, opts = {}) {
  const retries = opts.retries ?? CONFIG.MAX_RETRIES;
  const baseDelay = opts.baseDelay ?? CONFIG.RETRY_BASE_DELAY;
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt > retries) throw err;
      const delay = baseDelay * Math.pow(2, attempt - 1);
      await sleep(delay);
    }
  }
}

// ========= 账号管理 =========
function getAccountsFromEnv() {
  const envValue = (process.env.SGS_TOKENS || '').trim();
  if (!envValue) {
    log('error', `请配置环境变量 ${ENV_NAME}`);
    log('info', `格式: 备注+++token+++clientId`);
    process.exit(1);
  }
  const lines = envValue.split('\n').map(l => l.trim()).filter(Boolean);
  const accounts = lines.map(line => {
    const parts = line.split('+++');
    return {
      name: parts[0] || '未知账号',
      token: parts[1] || '',
      clientId: parts[2] || DEFAULT_CLIENT_ID,
      appToken: (parts[3] || '').trim()   // 可选：答题页用的 APP 端 token
    };
  }).filter(a => a.token);
  if (accounts.length === 0) { log('error', '未找到有效账号配置'); process.exit(1); }
  log('success', `共读取到 ${accounts.length} 个账号`);
  return accounts;
}

// ========= 请求实例生成 =========
function createRequestInstance(account) {
  const commonHeaders = {
    'Authorization': `Bearer ${account.token}`,
    'AppVersion-Code': '720',
    'xweb_xhr': '1',
    'App-System': 'weixin',
    'client-Id': account.clientId,
    'App-Version': CONFIG.APP_VERSION,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Content-Type': 'application/json',
    'platform': 'weixin',
    'Accept': '*/*',
    'Referer': `https://servicewechat.com/${CONFIG.APP_ID}/636/page-frame.html`,
    'Accept-Language': 'zh-CN,zh;q=0.9'
  };

  const apiXh = axios.create({
    baseURL: CONFIG.BASE_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: { ...commonHeaders, 'App-Code': CONFIG.APP_CODE }
  });

  const forum = axios.create({
    baseURL: CONFIG.FORUM_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: commonHeaders
  });

  // 简单拦截器：把非 2xx 当作错误抛出（方便 retry）
  [apiXh, forum].forEach(inst => {
    inst.interceptors.response.use(
      r => r,
      e => { throw (e.response ? new Error(JSON.stringify({ status: e.response.status, data: e.response.data })) : e); }
    );
  });

  return { apiXh, forum };
}

// 答题相关的接口（含答题页 SSR）只认 APP 端 token，这里单独建一个实例
function createAppInstance(account) {
  const inst = axios.create({
    baseURL: CONFIG.BASE_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: {
      'Authorization': `Bearer ${account.appToken}`,
      'App-System': 'h5',
      'App-Code': '1',
      'App-Version': '5.2.1',
      'client-Id': '',
      'AppVersion-Code': '',
      'Content-Type': 'application/json'
    }
  });
  inst.interceptors.response.use(
    r => r,
    e => { throw (e.response ? new Error(JSON.stringify({ status: e.response.status, data: e.response.data })) : e); }
  );
  return inst;
}

// ========= 公共请求封装 =========
async function requestWithRetry(inst, method, url, data = null, opts = {}) {
  return retryable(async () => {
    const config = { url, method, timeout: CONFIG.REQUEST_TIMEOUT };
    if (method.toLowerCase() === 'get') config.params = data;
    else config.data = data;
    const res = await inst.request(config);
    return res;
  }, opts);
}

// ========= 签到与用户信息 =========
async function getUserInfo(forumInstance, account) {
  try {
    log('info', '获取用户信息...', account.name);
    const res = await requestWithRetry(forumInstance, 'get', '/api/profile');
    if (res.data && res.data.code === 0) {
      const user = res.data.data || {};
      log('success', `用户: ${user.nick_name || '-'}, 豆子: ${user.coin ?? 0}`, account.name);
      return user;
    }
    throw new Error(res.data?.msg || '未知响应');
  } catch (err) {
    log('warning', `获取用户信息失败: ${err.message}`, account.name);
    return null;
  }
}

async function doSignIn(forumInstance, account) {
  try {
    log('info', '执行签到...', account.name);
    const res = await requestWithRetry(forumInstance, 'post', '/api/user/signIn', {});
    if (res.data && res.data.code === 0) {
      const reward = res.data.data?.num || 0;
      // 今天已经签过时接口仍返回成功，但奖励是 0，这里单独说明，避免看起来像"签到失败"
      if (reward > 0) log('success', `签到成功，获得 ${reward} 豆子`, account.name);
      else log('success', '今日已签到（本轮无新增豆子）', account.name);
      return { success: true, reward, already: reward === 0 };
    }
    log('info', `签到未成功: ${res.data?.msg || '未知原因'}`, account.name);
    return { success: false, message: res.data?.msg || '签到未成功' };
  } catch (err) {
    log('warning', `签到异常: ${err.message}`, account.name);
    return { success: false, message: err.message };
  }
}

// ========= 核心 API =========
async function getTaskList(apiXhInstance, account) {
  try {
    log('info', '获取任务列表...', account.name);
    const res = await requestWithRetry(apiXhInstance, 'get', '/task/sgxh-task/taskList');
    if (res.data && (res.data.code === 1000 || res.data.code === 0)) {
      return res.data.data || [];
    }
    log('warning', `获取任务列表异常: ${res.data?.message || JSON.stringify(res.data)}`, account.name);
    return [];
  } catch (err) {
    log('warning', `获取任务列表失败: ${err.message}`, account.name);
    return [];
  }
}

async function getHotPosts(apiXhInstance, account, limit = 10) {
  try {
    log('info', '获取热帖列表...', account.name);
    const res = await requestWithRetry(apiXhInstance, 'get', `/postings/hotList`, { gameId: CONFIG.GAME_ID });
    if (res.data && (res.data.code === 1000 || res.data.code === 0)) {
      const posts = res.data.data || [];
      const ids = posts.slice(0, limit).map(p => p.id || p.postId).filter(Boolean);
      log('success', `获取到 ${ids.length} 个帖子ID`, account.name);
      return ids;
    }
    log('warning', `获取热帖失败: ${res.data?.message || JSON.stringify(res.data)}`, account.name);
    return [];
  } catch (err) {
    log('warning', `获取热帖异常: ${err.message}`, account.name);
    return [];
  }
}

async function getPostDetail(forumInstance, account, postId) {
  try {
    const res = await requestWithRetry(forumInstance, 'get', `/api/topics/${postId}`, { include: 'user,label' });
    return res.data && res.data.code === 0 ? res.data : null;
  } catch (_) {
    return null;
  }
}

async function doLikePost(apiXhInstance, account, postId) {
  try {
    const res = await requestWithRetry(apiXhInstance, 'post', '/postings/sgxh/post/upvote', { postId, isUpvote: 1 });
    return { success: res.data?.code === 1000, message: res.data?.message };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

async function updateViewTaskProgress(apiXhInstance, account, postId) {
  try {
    // 优先调用两个接口组合
    const res1 = await requestWithRetry(apiXhInstance, 'post', '/user/act-user-task/updateTaskProgress', {
      channelId: CONFIG.EFFECTIVE_PARAMS.VIEW_TASK.channelId,
      postId,
      operationType: CONFIG.EFFECTIVE_PARAMS.VIEW_TASK.operationType,
      gameId: CONFIG.GAME_ID
    });

    await sleep(600);
    const res2 = await requestWithRetry(apiXhInstance, 'post', '/task/sgxh-task/updateTaskProgress', {
      operateType: CONFIG.EFFECTIVE_PARAMS.VIEW_TASK.operateType,
      gameId: CONFIG.GAME_ID
    });

    const ok = (res1.data && res1.data.code === 1000) || (res2.data && res2.data.code === 1000);
    return { success: ok, method1: res1.data, method2: res2.data };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

// ========= 任务分析与执行 =========
function analyzeTasks(tasks = []) {
  const result = { daily: [], byId: {}, completed: 0, total: tasks.length };
  tasks.forEach(t => {
    const taskInfo = {
      id: t.taskId,
      desc: t.taskDesc,
      type: t.taskType,
      progress: t.currentProgressValue ?? 0,
      target: t.targetProgressValue ?? 0,
      status: t.progressStatus ?? CONFIG.TASK_STATUS.NOT_STARTED,
      rewards: t.rewardInfos || [],
      taskProgressId: t.taskProgressId,
      canClaim: (t.progressStatus === CONFIG.TASK_STATUS.COMPLETED) && Boolean(t.taskProgressId)
    };
    result.byId[taskInfo.id] = taskInfo;
    if (taskInfo.type === 1) result.daily.push(taskInfo);
    if ((t.progressStatus ?? -1) >= CONFIG.TASK_STATUS.COMPLETED) result.completed++;
  });
  return result;
}

function getNeedExecuteCount(taskInfo) {
  if (!taskInfo) return 0;
  if (taskInfo.status >= CONFIG.TASK_STATUS.COMPLETED) return 0;
  return Math.max(0, (taskInfo.target || 0) - (taskInfo.progress || 0));
}

// 按"成功次数"驱动执行：失败（已点过赞/帖子失效/接口抽风）自动用后面的帖子补位，
// 而不是像以前那样"分配几次就打几次"，一次失败就永久差一次。
async function runUntilDone(items, need, action, label, accountName = '系统') {
  const results = [];
  const maxTries = Math.min(items.length, Math.max(need * 2, need + 8));
  let done = 0, tried = 0;
  for (const item of items) {
    if (done >= need || tried >= maxTries) break;
    tried++;
    try {
      const r = await action(item);
      if (r && r.ok) { done++; results.push(`✅ ${label} ${item} 成功`); }
      else results.push(`❌ ${label} ${item} 失败${r && r.msg ? `: ${r.msg}` : ''}`);
    } catch (err) {
      results.push(`❌ ${label} ${item} 异常: ${err.message}`);
    }
  }
  if (done < need) {
    log('warning', `${label}任务差 ${need - done} 次（成功 ${done}/${need}，实际尝试 ${tried} 次）`, accountName);
  }
  return { results, done };
}

async function executeLikeTask(apiXhInstance, forumInstance, account, taskInfo, postIds = []) {
  const need = getNeedExecuteCount(taskInfo);
  if (need <= 0 || !postIds.length) return { results: [], done: 0 };
  log('info', `执行点赞任务，需要点赞 ${need} 次`, account.name);

  const pool = shuffle([...postIds]);
  return runUntilDone(pool, need, async (postId) => {
    await getPostDetail(forumInstance, account, postId);
    await sleep(800);
    const like = await doLikePost(apiXhInstance, account, postId);
    if (like.success) {
      await updateViewTaskProgress(apiXhInstance, account, postId).catch(() => {});
    }
    await sleep(CONFIG.REQUEST_INTERVAL);
    return { ok: like.success, msg: like.message };
  }, '点赞', account.name);
}

async function executeViewTask(apiXhInstance, forumInstance, account, taskInfo, postIds = []) {
  const need = getNeedExecuteCount(taskInfo);
  if (need <= 0 || !postIds.length) return { results: [], done: 0 };
  log('info', `执行浏览任务，需要浏览 ${need} 次`, account.name);

  const pool = shuffle([...postIds]);
  const { results, done } = await runUntilDone(pool, need, async (postId) => {
    await getPostDetail(forumInstance, account, postId);
    await sleep(1200);
    const r = await updateViewTaskProgress(apiXhInstance, account, postId);
    if (r.success) {
      await sleep(800);
      await getPostDetail(forumInstance, account, postId);
    }
    await sleep(CONFIG.REQUEST_INTERVAL * 2);
    return { ok: r.success, msg: r.message };
  }, '浏览', account.name);

  // 检查最新进度
  await sleep(1500);
  const tasks = await getTaskList(apiXhInstance, account);
  const analysis = analyzeTasks(tasks);
  const viewTask = analysis.byId[CONFIG.KEY_TASKS.VIEW_3];
  if (viewTask) log('info', `浏览任务进度: ${viewTask.progress}/${viewTask.target}`, account.name);
  return { results, done };
}

async function executeShareTask(apiXhInstance, account, taskInfo) {
  const results = [];
  const need = getNeedExecuteCount(taskInfo);
  if (need <= 0) return results;
  log('info', `执行分享任务，需要分享 ${need} 次`, account.name);
  for (let i = 0; i < need; i++) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', '/task/sgxh-task/updateTaskProgress', {
        operateType: CONFIG.EFFECTIVE_PARAMS.SHARE_TASK.operateType,
        gameId: CONFIG.GAME_ID
      });
      if (res.data?.code === 1000) results.push('✅ 分享成功');
      else results.push(`❌ 分享失败: ${res.data?.message || JSON.stringify(res.data)}`);
    } catch (err) {
      results.push(`❌ 分享异常: ${err.message}`);
    }
    await sleep(CONFIG.REQUEST_INTERVAL);
  }
  return results;
}

async function claimAllRewards(apiXhInstance, account, tasks = []) {
  const results = [];
  let claimed = 0;
  for (const t of tasks) {
    if (!t || !t.canClaim || !t.taskProgressId) continue;
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', '/task/sgxh-task/getReward', { taskProgressId: t.taskProgressId });
      if (res.data?.code === 1000) { results.push(`✅ 任务 ${t.id} 奖励领取成功`); claimed++; }
      else if (res.data?.code === 4003) results.push(`ℹ️ 任务 ${t.id} 奖励已领取`);
      else results.push(`❌ 任务 ${t.id} 奖励领取失败: ${res.data?.message || JSON.stringify(res.data)}`);
    } catch (err) {
      results.push(`❌ 任务 ${t.id} 奖励领取异常: ${err.message}`);
    }
    await sleep(CONFIG.REQUEST_INTERVAL);
  }
  return { results, claimed };
}

// ========= 答题英雄（笔墨演武）=========
// 说明：答题页是服务端直出的 H5，题目（含正确选项序号 answer）就在页面数据里，
// 客户端只需在答完 10 题时 POST 一次 answers 数组，所以这里可以纯接口完成。
function decodeJwtPayload(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
}

// 答题页只认 APP 端 token：检查有没有、有没有过期
function checkAppToken(appToken) {
  if (!appToken) {
    return { ok: false, message: '需要 APP 端 token（SGS_TOKENS 第 4 段），小程序 token 取不到题目' };
  }
  const payload = decodeJwtPayload(appToken);
  if (!payload || !payload.exp) return { ok: true };   // 解不开就当没信息，交给服务端判断
  const leftMs = payload.exp * 1000 - Date.now();
  if (leftMs <= 0) {
    return { ok: false, message: 'APP token 已过期，请更新 SGS_TOKENS 第 4 段' };
  }
  const hours = Math.floor(leftMs / 3600000);
  return { ok: true, expiringSoon: hours < 24, message: `还有约 ${hours} 小时过期，记得更新` };
}

function decryptH5Payload(payload) {
  const key = Buffer.from(CONFIG.QUIZ.AES_KEY, 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  const text = Buffer.concat([decipher.update(payload, 'base64'), decipher.final()]).toString('utf8');
  return JSON.parse(text);
}

// H5 接口可能返回加密串（App-Code 1），也可能返回明文 JSON（App-Code 2），两种都兼容
function normalizeH5Body(body) {
  if (body === null || body === undefined) return null;
  if (typeof body === 'object') return body;
  if (typeof body !== 'string') return null;
  const text = body.trim();
  if (text.startsWith('{') || text.startsWith('[')) {
    try { return JSON.parse(text); } catch (_) { return null; }
  }
  try {
    return decryptH5Payload(text);
  } catch (err) {
    try { return JSON.parse(text); } catch (_) { return null; }
  }
}

function isH5Ok(body) {
  return Boolean(body) && (body.code === 0 || body.code === 1000 || body.success === true);
}

// 从答题页的 Next flight 数据里取出题目数组
function extractQuizQuestions(html) {
  if (typeof html !== 'string' || !html) return null;
  const parts = [];
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html))) {
    try { parts.push(JSON.parse(m[1])); } catch (_) { /* 跳过坏片段 */ }
  }
  const flight = parts.join('\n');
  const key = '"data":[';
  const start = flight.indexOf(key);
  if (start < 0) return null;

  // 从 '[' 开始做括号配平，注意跳过字符串里的括号和转义引号
  let i = start + key.length - 1;
  let depth = 0, inStr = false, esc = false;
  for (; i < flight.length; i++) {
    const ch = flight[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  let data;
  try { data = JSON.parse(flight.slice(start + key.length - 1, i)); } catch (err) { return null; }
  if (!Array.isArray(data) || !data.length) return null;

  return data.map((q, idx) => {
    let options = [];
    try { options = JSON.parse(q.options); } catch (_) { options = []; }
    return {
      index: idx + 1,
      question: q.question,
      options,
      answer: Number(q.answer),
      author: q.user_name || ''
    };
  }).filter(q => q.question && q.options.length && q.answer >= 1 && q.answer <= q.options.length);
}

async function getQuizInfo(apiXhInstance, account) {
  try {
    const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.QUIZ.INFO_PATH);
    const body = normalizeH5Body(res.data);
    if (!body) return null;
    if (!isH5Ok(body)) {
      log('warning', `答题信息获取失败: ${body.msg || body.message || JSON.stringify(body).slice(0, 120)}`, account.name);
      return null;
    }
    return body.data || null;
  } catch (err) {
    log('warning', `答题信息获取异常: ${err.message}`, account.name);
    return null;
  }
}

function readQuizCache() {
  if (!CONFIG.QUIZ.USE_CACHE) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG.QUIZ.CACHE_FILE, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    if (raw && raw.date === today && Array.isArray(raw.questions) && raw.questions.length) {
      return raw.questions;
    }
  } catch (_) { /* 没有缓存或已损坏 */ }
  return null;
}

function writeQuizCache(questions) {
  if (!CONFIG.QUIZ.USE_CACHE) return;
  try {
    fs.writeFileSync(CONFIG.QUIZ.CACHE_FILE, JSON.stringify({
      date: new Date().toISOString().slice(0, 10),
      questions
    }, null, 2), 'utf8');
  } catch (err) {
    log('warning', `答题缓存写入失败: ${err.message}`);
  }
}

// 拉取当日题目：优先用当天缓存，避免重复消耗挑战次数
async function fetchQuizQuestions(account) {
  const cached = readQuizCache();
  if (cached) {
    log('info', `使用今日缓存的题目（${cached.length} 题），不再消耗挑战次数`, account.name);
    return cached;
  }
  // 答题页是 SSR 的，需要带 token：cookie sessionid（线上）/ URL 参数（小程序内嵌）都带上
  const quizToken = account.appToken || account.token;
  const url = `${CONFIG.QUIZ.H5_URL}?c=${CONFIG.APP_CODE}&token=${encodeURIComponent(quizToken)}`;
  const res = await requestWithRetry(axios.create({
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: {
      'Cookie': `sessionid=${quizToken}`,
      'Authorization': `Bearer ${quizToken}`,
      'App-Code': CONFIG.APP_CODE,
      'App-System': 'weixin',
      'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36'
    }
  }), 'get', url);
  const questions = extractQuizQuestions(res.data);
  if (!questions) return null;
  writeQuizCache(questions);
  return questions;
}

async function submitQuizAnswers(apiXhInstance, account, answers) {
  const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.QUIZ.SUBMIT_PATH, { answers });
  const body = normalizeH5Body(res.data);
  if (!body) return { ok: false, message: '无法解析响应' };
  if (!isH5Ok(body)) return { ok: false, message: body.msg || body.message || JSON.stringify(body).slice(0, 120) };
  return { ok: true, data: body.data || {} };
}

async function claimQuizBonus(apiXhInstance, account) {
  try {
    const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.QUIZ.BONUS_PATH, {});
    const body = normalizeH5Body(res.data);
    if (!body) return { ok: false, message: '无法解析响应' };
    if (!isH5Ok(body)) return { ok: false, message: body.msg || body.message || '领取失败' };
    return { ok: true, data: body.data || {} };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

async function runQuizTask(apiXhInstance, account) {
  const result = { ok: false, rounds: 0, value: 0, coin: 0, answers: 0, bonus: 0, message: '' };
  if (!CONFIG.QUIZ.ENABLED) return result;

  // 答题页是 APP 的 SSR 页面，只认 APP 端 token（小程序 token 拿不到题目）
  const appTokenState = checkAppToken(account.appToken);
  if (!appTokenState.ok) {
    log('warning', `答题跳过：${appTokenState.message}`, account.name);
    result.message = appTokenState.message;
    return result;
  }
  if (appTokenState.expiringSoon) {
    log('warning', `答题用的 APP token ${appTokenState.message}`, account.name);
  }

  const info = await getQuizInfo(apiXhInstance, account);
  if (!info) { result.message = '题目信息不可用'; return result; }

  log('info', `答题进度: 今日 ${info.today_times ?? 0}/${CONFIG.QUIZ.DAILY_LIMIT} 次, 我的贡献 ${info.my_value ?? 0}, 城池耐久 ${info.current_value ?? 0}/${info.total_value ?? 0}`, account.name);

  if (info.is_today_finish) {
    log('info', '今日答题已完成，跳过', account.name);
    result.ok = true;
    result.message = '今日已完成';
    return result;
  }
  // 一天多次运行时的去重：服务端已记录今天答过几轮，够了就不再开新一轮
  if (Number(info.today_times ?? 0) >= CONFIG.QUIZ.DAILY_ROUNDS) {
    log('info', `今日已答 ${info.today_times} 轮（上限 ${CONFIG.QUIZ.DAILY_ROUNDS}），跳过答题`, account.name);
    result.ok = true;
    result.message = `今日已答 ${info.today_times} 轮`;
    return result;
  }
  if ((info.today_times ?? 0) >= CONFIG.QUIZ.DAILY_LIMIT) {
    log('warning', `今日挑战次数已用完（${info.today_times}/${CONFIG.QUIZ.DAILY_LIMIT}）`, account.name);
    result.message = '次数已用完';
    return result;
  }

  const testCount = CONFIG.QUIZ.TEST_ANSWER_COUNT;
  for (let round = 1; round <= CONFIG.QUIZ.MAX_ROUNDS; round++) {
    let questions;
    try {
      questions = await fetchQuizQuestions(account);
    } catch (err) {
      log('warning', `答题页获取失败: ${err.message}`, account.name);
      result.message = err.message;
      return result;
    }
    if (!questions || !questions.length) {
      log('warning', '没拿到题目（可能次数已用完或 token 无效）', account.name);
      result.message = '未获取到题目';
      return result;
    }

    // 测试模式：只答前 N 题就"退出"，不提交，不消耗成绩
    if (testCount > 0 && testCount < questions.length) {
      const partial = questions.slice(0, testCount);
      partial.forEach(q => log('info', `[测试] ${q.index}. ${q.question} → ${'ABCDEFG'[q.answer - 1]}. ${q.options[q.answer - 1]}`, account.name));
      log('info', `测试模式：只答 ${testCount}/${questions.length} 题，未提交（本次不消耗答题成绩）`, account.name);
      result.ok = true;
      result.testMode = true;
      result.answers = testCount;
      result.rounds += 1;
      result.message = `测试模式：答 ${testCount} 题未提交`;
      break;
    }

    const answers = questions.map(q => q.answer);
    log('info', `提交答案 ${answers.map((a, i) => `${i + 1}:${'ABCDEFG'[a - 1]}`).join(' ')}`, account.name);

    const submit = await submitQuizAnswers(apiXhInstance, account, answers);
    if (!submit.ok) {
      log('warning', `答题提交失败: ${submit.message}`, account.name);
      result.message = submit.message;
      return result;
    }
    result.rounds += 1;
    result.answers = questions.length;
    result.value += Number(submit.data.get_value || 0);
    result.coin += Number(submit.data.get_coin || 0);
    log('success', `答题完成：贡献 +${submit.data.get_value || 0}, 咸豆 +${submit.data.get_coin || 0}`, account.name);
    result.ok = true;

    await sleep(CONFIG.REQUEST_INTERVAL);

    // 打满一轮后看是否还有次数，没有就收工
    const latest = await getQuizInfo(apiXhInstance, account);
    if (!latest || latest.is_today_finish || (latest.today_times ?? 0) >= CONFIG.QUIZ.DAILY_LIMIT) break;
  }

  // 城池攻破有额外奖励
  const after = await getQuizInfo(apiXhInstance, account);
  if (after && after.is_bonus) {
    const bonus = await claimQuizBonus(apiXhInstance, account);
    if (bonus.ok) {
      result.bonus = Number(bonus.data.value || bonus.data.coin || 0);
      log('success', `答题奖励领取成功${result.bonus ? `（+${result.bonus}）` : ''}`, account.name);
    } else {
      log('warning', `答题奖励领取失败: ${bonus.message}`, account.name);
    }
  }
  return result;
}

// ========= 每日评论 =========
// 论坛接口：POST /api/topics/{id}/replies，正文字段是 contents（回复对象里就叫 contents）
function readCommentCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG.COMMENT.CACHE_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (_) { return null; }
}

function writeCommentCache(postId) {
  try {
    fs.writeFileSync(CONFIG.COMMENT.CACHE_FILE, JSON.stringify({
      date: new Date().toISOString().slice(0, 10),
      postId
    }), 'utf8');
  } catch (_) { /* 写不了就算了，不影响主流程 */ }
}

async function postDailyComment(forumInstance, account, postIds = []) {
  const result = { ok: false, postId: null, text: CONFIG.COMMENT.TEXT, message: '' };
  if (!CONFIG.COMMENT.ENABLED) return result;
  if (!postIds.length) { result.message = '没有可用帖子'; return result; }

  const today = new Date().toISOString().slice(0, 10);
  if (CONFIG.COMMENT.ONCE_PER_DAY) {
    const cached = readCommentCache();
    if (cached && cached.date === today) {
      result.ok = true;
      result.postId = cached.postId;
      result.message = '今天已评论过';
      log('info', `今天已在帖子 ${cached.postId} 评论过，跳过`, account.name);
      return result;
    }
  }

  const postId = postIds[0];
  result.postId = postId;
  log('info', `发表评论「${CONFIG.COMMENT.TEXT}」到帖子 ${postId}`, account.name);

  const tryPost = async (payload) => {
    const res = await requestWithRetry(forumInstance, 'post', `/api/topics/${postId}/replies`, payload);
    return res.data || {};
  };

  try {
    let body = await tryPost({ contents: CONFIG.COMMENT.TEXT });
    // 字段名兜底：个别版本用 content 而不是 contents
    if (body && body.code !== 0 && /参数|校验|不能为空|missing/i.test(String(body.msg || body.message || ''))) {
      body = await tryPost({ content: CONFIG.COMMENT.TEXT });
    }
    if (body && body.code === 0) {
      result.ok = true;
      writeCommentCache(postId);
      log('success', `评论成功：帖子 ${postId} ← 「${CONFIG.COMMENT.TEXT}」`, account.name);
    } else {
      result.message = (body && (body.msg || body.message)) || '未知响应';
      log('warning', `评论失败: ${result.message}`, account.name);
    }
  } catch (err) {
    result.message = err.message;
    log('warning', `评论异常: ${err.message}`, account.name);
  }
  return result;
}

// ========= 签到福利 · 热力奖励 =========
// 热力横幅：热力值每涨 100 解锁一档奖励，已领取的 received=true，够门槛就能领
async function runHeatTask(apiXhInstance, account) {
  const result = { ok: false, heatValue: 0, claimable: 0, claimed: 0, coin: 0, message: '' };
  if (!CONFIG.HEAT.ENABLED) return result;

  let body;
  try {
    const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.HEAT.PROGRESS_PATH);
    body = normalizeH5Body(res.data);
  } catch (err) {
    log('warning', `热力奖励查询失败: ${err.message}`, account.name);
    result.message = err.message;
    return result;
  }
  if (!body || !isH5Ok(body) || !body.data) {
    log('info', `热力奖励跳过：${(body && (body.message || body.msg)) || '接口异常'}`, account.name);
    result.message = (body && (body.message || body.msg)) || '接口异常';
    return result;
  }

  const heatValue = Number(body.data.heatValue || 0);
  const rewards = Array.isArray(body.data.rewards) ? body.data.rewards : [];
  result.heatValue = heatValue;

  // 够门槛且没领过的（ui 里还会跳过 id==='last' 的占位项）
  const pending = rewards
    .filter(r => r && r.id !== 'last' && !r.received && Number(r.heatThreshold || 0) <= heatValue)
    .slice(0, CONFIG.HEAT.MAX_CLAIMS);
  result.claimable = pending.length;

  if (!pending.length) {
    // rewards 是按门槛倒序排的，取"未领且高于当前热力值"里门槛最小的那个才是下一档
    const next = rewards
      .filter(r => r && r.id !== 'last' && !r.received && Number(r.heatThreshold || 0) > heatValue)
      .sort((a, b) => Number(a.heatThreshold) - Number(b.heatThreshold))[0];
    log('info', `热力奖励：热力 ${heatValue}，暂无可领取${next ? `（下一档 ${next.heatThreshold}）` : ''}`, account.name);
    result.ok = true;
    result.message = '无待领取';
    return result;
  }

  log('info', `热力奖励：热力 ${heatValue}，可领取 ${pending.length} 个`, account.name);
  for (const reward of pending) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.HEAT.CLAIM_PATH, { id: reward.id });
      const rb = normalizeH5Body(res.data);
      if (rb && isH5Ok(rb)) {
        result.claimed++;
        if (Number(reward.rewardType) === CONFIG.HEAT.REWARD_TYPE_COIN) {
          result.coin += Number(reward.rewardContent || 0);
          log('success', `热力奖励「${reward.rewardTitle}」领取成功 +${reward.rewardContent || 0}咸豆`, account.name);
        } else {
          log('success', `热力奖励「${reward.rewardTitle}」领取成功（游戏内道具，需绑定角色）`, account.name);
        }
      } else {
        log('warning', `热力奖励「${reward.rewardTitle}」领取失败: ${(rb && (rb.message || rb.msg)) || '未知'}`, account.name);
      }
    } catch (err) {
      log('warning', `热力奖励「${reward.rewardTitle}」领取异常: ${err.message}`, account.name);
    }
    await sleep(800);
  }
  result.ok = result.claimed > 0;
  result.message = result.claimed ? '已领取' : '领取失败';
  return result;
}

// ========= 公会每日任务 =========
// 签到福利 → 公会福利 → 公会任务 → 每日任务：列表 status=1 可领，逐个 GET 领取
async function getGuildDailyTasks(apiXhInstance, account) {
  const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.GUILD.DAILY_PATH);
  const body = normalizeH5Body(res.data);
  if (!body) return { tasks: null, message: '无法解析响应' };
  if (!isH5Ok(body)) return { tasks: null, message: body.message || body.msg || '接口异常' };
  return { tasks: Array.isArray(body.data) ? body.data : [], message: '' };
}

async function runGuildTask(apiXhInstance, account) {
  const result = { ok: false, total: 0, claimable: 0, claimed: 0, points: 0, message: '' };
  if (!CONFIG.GUILD.ENABLED) return result;

  let list;
  try {
    list = await getGuildDailyTasks(apiXhInstance, account);
  } catch (err) {
    log('warning', `公会任务列表获取失败: ${err.message}`, account.name);
    result.message = err.message;
    return result;
  }
  if (!list.tasks) {
    log('info', `公会任务跳过：${list.message}`, account.name);
    result.message = list.message;
    return result;
  }

  result.total = list.tasks.length;
  const pending = list.tasks.filter(t => t && t.status === CONFIG.GUILD.STATUS_CLAIMABLE);
  result.claimable = pending.length;
  if (!pending.length) {
    log('info', `公会任务：${result.total} 个任务，暂无可领取`, account.name);
    result.ok = true;
    result.message = '无待领取';
    return result;
  }

  log('info', `公会任务：${result.total} 个，可领取 ${pending.length} 个`, account.name);
  for (const task of pending) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.GUILD.BONUS_PATH, {
        taskId: task.id,
        type: CONFIG.GUILD.DAILY_TYPE
      });
      const body = normalizeH5Body(res.data);
      if (body && isH5Ok(body)) {
        result.claimed++;
        result.points += Number(task.bonusNum || 0);
        log('success', `公会任务「${task.title}」领取成功 +${task.bonusNum || 0}积分`, account.name);
      } else {
        log('warning', `公会任务「${task.title}」领取失败: ${(body && (body.message || body.msg)) || '未知'}`, account.name);
      }
    } catch (err) {
      log('warning', `公会任务「${task.title}」领取异常: ${err.message}`, account.name);
    }
    await sleep(800);
  }
  result.ok = result.claimed > 0;
  result.message = result.claimed ? '已领取' : '领取失败';
  return result;
}

// 补跑：进度没走完（手机先手动点过、帖子失效、接口抖动）时，换一批帖子再来一轮
async function topUpDailyTasks(apiXhInstance, forumInstance, account, postIds = []) {
  const analysis = analyzeTasks(await getTaskList(apiXhInstance, account));
  const extra = [];
  const likeTask = analysis.byId[CONFIG.KEY_TASKS.LIKE_10];
  const viewTask = analysis.byId[CONFIG.KEY_TASKS.VIEW_3];

  if (getNeedExecuteCount(likeTask) > 0 && postIds.length) {
    log('info', `点赞任务未完成（${likeTask.progress}/${likeTask.target}），补跑`, account.name);
    extra.push(...(await executeLikeTask(apiXhInstance, forumInstance, account, likeTask, postIds)).results);
  }
  if (getNeedExecuteCount(viewTask) > 0 && postIds.length) {
    log('info', `浏览任务未完成（${viewTask.progress}/${viewTask.target}），补跑`, account.name);
    extra.push(...(await executeViewTask(apiXhInstance, forumInstance, account, viewTask, postIds)).results);
  }
  return extra;
}

// 领奖：领取后重新拉一次，服务端有延迟时再补一轮
async function claimUpdatedRewards(apiXhInstance, account) {
  let claimed = 0, analysis = null;
  for (let round = 1; round <= 2; round++) {
    analysis = analyzeTasks(await getTaskList(apiXhInstance, account));
    const r = await claimAllRewards(apiXhInstance, account, analysis.daily);
    claimed += r.claimed;
    if (round === 1) await sleep(1500);
  }
  const remaining = analysis.daily
    .filter(t => t.status < CONFIG.TASK_STATUS.COMPLETED)
    .map(t => `${t.desc || t.id} ${t.progress}/${t.target}`);
  return {
    claimed,
    tasks: { total: analysis.total, completed: analysis.completed },
    remaining
  };
}

// ========= 赚社区币 · 每日赚币 =========
// 我的 → 赚社区币 → 每日赚币：分组列表里 taskClazz=1 那组，progressStatus=1 即可领
async function getCoinTaskGroups(apiXhInstance, account) {
  const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.COIN.LIST_PATH);
  const body = normalizeH5Body(res.data);
  if (!body) return { groups: null, message: '无法解析响应' };
  if (!isH5Ok(body)) return { groups: null, message: body.message || body.msg || '接口异常' };
  return { groups: Array.isArray(body.data) ? body.data : [], message: '' };
}

async function runCoinTask(apiXhInstance, account) {
  const result = { ok: false, total: 0, claimable: 0, claimed: 0, coin: 0, message: '' };
  if (!CONFIG.COIN.ENABLED) return result;

  let list;
  try {
    list = await getCoinTaskGroups(apiXhInstance, account);
  } catch (err) {
    log('warning', `每日赚币任务列表获取失败: ${err.message}`, account.name);
    result.message = err.message;
    return result;
  }
  if (!list.groups) {
    log('info', `每日赚币跳过：${list.message}`, account.name);
    result.message = list.message;
    return result;
  }

  // 优先取"每日赚币"分组；结构变化时退化为扫全部分组
  const group = list.groups.find(g => g && g.taskClazz === CONFIG.COIN.CLAZZ) || null;
  const tasks = group && Array.isArray(group.taskInfos)
    ? group.taskInfos
    : [].concat(...list.groups.map(g => (g && g.taskInfos) || []));

  result.total = tasks.length;
  const pending = tasks.filter(t => t && t.progressStatus === CONFIG.COIN.STATUS_CLAIMABLE && t.taskProgressId);
  result.claimable = pending.length;
  if (!pending.length) {
    log('info', `每日赚币：${result.total} 个任务，暂无可领取`, account.name);
    result.ok = true;
    result.message = '无待领取';
    return result;
  }

  log('info', `每日赚币：${result.total} 个任务，可领取 ${pending.length} 个`, account.name);
  for (const task of pending) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.COIN.CLAIM_PATH, {
        taskProgressId: task.taskProgressId
      });
      const body = normalizeH5Body(res.data);
      if (body && isH5Ok(body)) {
        result.claimed++;
        const coin = (task.rewardInfos || [])
          .filter(r => r && r.type === 1)
          .reduce((sum, r) => sum + Number(r.amount || 0), 0);
        result.coin += coin;
        log('success', `每日赚币「${task.taskDesc}」领取成功${coin ? ` +${coin}社区币` : ''}`, account.name);
      } else {
        log('warning', `每日赚币「${task.taskDesc}」领取失败: ${(body && (body.message || body.msg)) || '未知'}`, account.name);
      }
    } catch (err) {
      log('warning', `每日赚币「${task.taskDesc}」领取异常: ${err.message}`, account.name);
    }
    await sleep(800);
  }
  result.ok = result.claimed > 0;
  result.message = result.claimed ? '已领取' : '领取失败';
  return result;
}

// ========= 单账号处理主流程 =========
async function processAccount(account) {
  const result = { name: account.name, signIn: { success: false, reward: 0 }, userInfo: null, tasks: { total: 0, completed: 0 }, dailyResults: [], rewards: { claimed: 0 } };
  log('info', `\n======= 处理账号: ${account.name} =======`, account.name);
  try {
    const { apiXh, forum } = createRequestInstance(account);
    // 用户信息
    result.userInfo = await getUserInfo(forum, account);
    await sleep(400);
    // 签到
    result.signIn = await doSignIn(forum, account);
    await sleep(400);
    // 任务列表
    const tasks = await getTaskList(apiXh, account);
    const taskAnalysis = analyzeTasks(tasks);
    result.tasks = { total: taskAnalysis.total, completed: taskAnalysis.completed };
    log('info', `任务完成情况: ${taskAnalysis.completed}/${taskAnalysis.total}`, account.name);
    // 获取热帖
    const postIds = await getHotPosts(apiXh, account, 15);
    if (postIds.length < 5) {
      log('warning', '帖子数量不足，跳过部分任务', account.name);
    }
    // 每日任务执行
    const likeTask = taskAnalysis.byId[CONFIG.KEY_TASKS.LIKE_10];
    const viewTask = taskAnalysis.byId[CONFIG.KEY_TASKS.VIEW_3];
    const shareTask = taskAnalysis.byId[CONFIG.KEY_TASKS.SHARE_1];

    // ① 先发一条每日评论（首页帖子下，每天一次）
    result.comment = await postDailyComment(forum, account, postIds);
    await sleep(CONFIG.REQUEST_INTERVAL);

    if (likeTask && postIds.length) {
      result.dailyResults.push(...(await executeLikeTask(apiXh, forum, account, likeTask, postIds)).results);
    }
    if (viewTask && postIds.length) {
      result.dailyResults.push(...(await executeViewTask(apiXh, forum, account, viewTask, postIds)).results);
    }
    if (shareTask) {
      result.dailyResults.push(...await executeShareTask(apiXh, account, shareTask));
    }

    // 答题英雄（笔墨演武）：有 APP token 就走 APP 通道（答题页只认它）
    await sleep(500);
    result.quiz = await runQuizTask(account.appToken ? createAppInstance(account) : apiXh, account);

    // 补跑一轮：用更深的帖子池，把没满的任务补上
    await sleep(CONFIG.REQUEST_INTERVAL);
    const topUpPool = await getHotPosts(apiXh, account, 30);
    result.dailyResults.push(...await topUpDailyTasks(apiXh, forum, account, topUpPool));

    // 领奖
    await sleep(1000);
    const claimResult = await claimUpdatedRewards(apiXh, account);
    result.rewards.claimed = claimResult.claimed;
    result.tasks = claimResult.tasks;
    result.remaining = claimResult.remaining;
    if (claimResult.remaining.length) {
      log('warning', `仍有任务未完成: ${claimResult.remaining.join('、')}`, account.name);
    }

    // 签到福利：热力横幅奖励领取
    await sleep(500);
    result.heat = await runHeatTask(apiXh, account);

    // 公会每日任务领取（放在最后）
    await sleep(500);
    result.guild = await runGuildTask(apiXh, account);

    // 赚社区币 · 每日赚币领取（真正最后一步）
    await sleep(500);
    result.coin = await runCoinTask(apiXh, account);

    log('success', `处理完成，${result.signIn.reward > 0 ? `签到成功 +${result.signIn.reward}豆` : (result.signIn.success ? '今日已签到' : '签到失败')}, 领取 ${claimResult.claimed} 个奖励`, account.name);
  } catch (err) {
    log('error', `处理失败: ${err.message}`, account.name);
  }
  return result;
}

// ========= 汇总与通知 =========
function generateSummary(results) {
  let summary = `📊 三国杀任务执行汇总（修复版 + 签到功能）\n\n`;
  let totalSignSuccess = 0;
  results.forEach((r, i) => {
    summary += `👤 账号 ${i + 1}: ${r.name}\n`;
    summary += `  签到: ${r.signIn.success ? (r.signIn.reward > 0 ? `✅ 成功 (+${r.signIn.reward}豆)` : `✅ 今日已签到`) : `❌ 失败`}\n`;
    summary += `  任务完成: ${r.tasks.completed}/${r.tasks.total}\n`;
    summary += `  领取奖励: ${r.rewards.claimed} 个\n`;
    const successCount = (r.dailyResults || []).filter(x => x.includes('✅')).length;
    summary += `  每日任务成功: ${successCount} 次\n`;
    if (r.quiz) {
      const q = r.quiz;
      if (q.testMode) {
        summary += `  答题英雄: 🧪 测试模式，答 ${q.answers} 题未提交\n`;
      } else if (q.answers) {
        summary += `  答题英雄: ✅ ${q.rounds} 轮 / ${q.answers} 题, 贡献 +${q.value}, 咸豆 +${q.coin}` +
          (q.bonus ? `, 破城奖励 +${q.bonus}` : '') + `\n`;
      } else if (/今日已|需要 APP 端 token|已过期/.test(q.message || '')) {
        summary += `  答题英雄: ℹ️ ${q.message}\n`;
      } else {
        summary += `  答题英雄: ⚠️ ${q.message || '未执行'}\n`;
      }
    }
    if (r.remaining && r.remaining.length) summary += `  ⚠️ 未完成: ${r.remaining.join('、')}\n`;
    if (r.comment) {
      const c = r.comment;
      if (c.ok) summary += `  每日评论: ✅ 帖子 ${c.postId} ← 「${c.text}」${c.message === '今天已评论过' ? '（今日已发）' : ''}\n`;
      else summary += `  每日评论: ⚠️ ${c.message || '未执行'}\n`;
    }
    if (r.guild) {
      const g = r.guild;
      if (g.claimed) summary += `  公会任务: ✅ 领取 ${g.claimed}/${g.claimable} 个, +${g.points} 积分\n`;
      else summary += `  公会任务: ${g.message || '无待领取'}\n`;
    }
    if (r.coin) {
      const c = r.coin;
      if (c.claimed) summary += `  每日赚币: ✅ 领取 ${c.claimed}/${c.claimable} 个, +${c.coin} 社区币\n`;
      else summary += `  每日赚币: ${c.message || '无待领取'}\n`;
    }
    if (r.heat) {
      const h = r.heat;
      if (h.claimed) summary += `  热力奖励: ✅ 领取 ${h.claimed}/${h.claimable} 个, +${h.coin} 咸豆（热力 ${h.heatValue}）\n`;
      else summary += `  热力奖励: ${h.message || '无待领取'}（热力 ${h.heatValue}）\n`;
    }
    summary += `\n`;
    if (r.signIn.success) totalSignSuccess++;
  });
  summary += `📈 总体统计:\n  签到成功: ${totalSignSuccess}/${results.length} 个账号\n`;
  summary += `⏰ 执行时间: ${new Date().toLocaleString('zh-CN')}`;
  return summary;
}

async function sendNotification(summary) {
  const title = `三国杀任务执行结果（修复版 + 签到功能）`;
  if (typeof notify.sendNotify === 'function') {
    try { await notify.sendNotify(title, summary); return; } catch (err) { /* fallback to console */ }
  }
  console.log(`\n${title}\n${summary}`);
}

// ========= 主入口 =========
async function main() {
  log('info', '🚀 三国杀任务开始执行（优化版 + 签到功能）');
  const accounts = getAccountsFromEnv();
  const accountResults = [];
  for (let i = 0; i < accounts.length; i++) {
    const res = await processAccount(accounts[i]);
    accountResults.push(res);
    if (i < accounts.length - 1) await sleep(CONFIG.ACCOUNT_INTERVAL);
  }
  const summary = generateSummary(accountResults);
  await sendNotification(summary);
  log('success', '🎉 所有账号处理完成');
}

if (require.main === module) {
  main().catch(e => { console.error('❌ 脚本执行失败:', e); process.exit(1); });
}

module.exports = { main, _internal: { extractQuizQuestions, normalizeH5Body, decryptH5Payload, postDailyComment, runGuildTask, runCoinTask, runHeatTask, runQuizTask, checkAppToken } };
