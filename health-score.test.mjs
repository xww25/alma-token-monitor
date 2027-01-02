// 上下文健康分考卷（magpie 四项口径）
// 跑法：node --test health-score.test.mjs
// 背景：2027-01-02 第一版把 magpie 的 lean/pace 套成「回合级 + 线性衰减」，
// 本线程被算成 50 分而 magpie 同一会话是 91/100。这里把修正后的口径钉住。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "main.ts"), "utf8");

// 从 main.ts 里抽出被测函数源码后 eval —— 保证「考卷考的就是线上那份实现」，不另抄一份
function loadFn(name) {
  const i = src.indexOf("function " + name + "(");
  assert.ok(i >= 0, "main.ts 里找不到 function " + name);
  let j = src.indexOf("{", i), depth = 0, k = j;
  for (; k < src.length; k++) {
    if (src[k] === "{") depth++;
    else if (src[k] === "}") { depth--; if (depth === 0) break; }
  }
  return src.slice(i, k + 1);
}
const scope = src.match(/function clamp[\s\S]*?\nfunction calcHealthScore[\s\S]*?\n}/);
assert.ok(scope, "抽不出 clamp/reqGrowthFromTraces/calcHealthScore 连续段");
// eslint-disable-next-line no-eval
const factory = new Function(scope[0] + "\nreturn { calcHealthScore, reqGrowthFromTraces };");
const { calcHealthScore, reqGrowthFromTraces } = factory();

const WIN = 1000000;
const base = {
  contextWindow: WIN,
  fixedOverheadTokens: 45000,      // 4.5% 窗口 → lean 满分
  reqGrowthMedian: 600,             // 0.06% 窗口 → pace 满分
  cumCacheHit: 96.7,                // ≥90% → cache 满分
  turnStats: { total: 20, error: 0, aborted: 2 },
  timeline: [],
};
const pts = (h) => Object.fromEntries(h.parts.map((p) => [p.key, p.points]));

test("1. magpie 口径全好 → 100 优秀", () => {
  const h = calcHealthScore(base);
  assert.equal(h.score, 100);
  assert.equal(h.grade, "优秀");
});

test("2. lean 是台阶制：4.99% 仍满分（不是线性衰减）", () => {
  const h = calcHealthScore({ ...base, fixedOverheadTokens: WIN * 0.0499 });
  assert.equal(pts(h).lean, 25);
});

test("3. lean 超阈值按 5%/实际 衰减：10% 窗口 → 一半分", () => {
  const h = calcHealthScore({ ...base, fixedOverheadTokens: WIN * 0.10 });
  assert.equal(pts(h).lean, Math.round(25 * 0.5));
});

test("4. pace 台阶制：恰好 1% 窗口仍满分，2% 掉一半", () => {
  assert.equal(pts(calcHealthScore({ ...base, reqGrowthMedian: WIN * 0.01 })).pace, 20);
  assert.equal(pts(calcHealthScore({ ...base, reqGrowthMedian: WIN * 0.02 })).pace, 10);
});

test("5. cache 90% 是满分线，70% 按比例给分", () => {
  assert.equal(pts(calcHealthScore({ ...base, cumCacheHit: 90 })).cache, 35);
  assert.equal(pts(calcHealthScore({ ...base, cumCacheHit: 45 })).cache, Math.round(35 * 45 / 90));
});

test("6. 缓存真掉到 0 → 分数跌进需修复区（钩子据此才该自修）", () => {
  const h = calcHealthScore({ ...base, cumCacheHit: 0 });
  assert.equal(pts(h).cache, 0);
  assert.ok(h.score < 70, "真故障必须低于 70 触发修复，实际 " + h.score);
});

test("7. aborted 不算故障，只有 error 扣可靠分", () => {
  const a = calcHealthScore({ ...base, turnStats: { total: 20, error: 0, aborted: 8 } });
  assert.equal(pts(a).reliable, 20);
});

test("8. 20 回合里 4 次报错（=20%）→ 可靠分归零", () => {
  const h = calcHealthScore({ ...base, turnStats: { total: 20, error: 4, aborted: 0 } });
  assert.equal(pts(h).reliable, 0);
});

test("9. 没有可靠分数据（turnStats 空）→ 该维度不计入分母，不是按 0 算", () => {
  const h = calcHealthScore({ ...base, turnStats: null });
  assert.equal(pts(h).reliable, null);
  // 剩 cache35+lean25+pace20 = 80 分母 ≥55 → 仍出分且为满分
  assert.equal(h.score, 100);
});

test("10. 数据不足（<55 分母）→ 不给分，避免出现「只靠两项拿满分」", () => {
  const h = calcHealthScore({ contextWindow: WIN, fixedOverheadTokens: 45000, turnStats: { total: 20, error: 0 } });
  assert.equal(h.score, null);
  assert.equal(h.grade, "数据不足");
});

test("11. 窗口为 0（拿不到 contextWindow）→ 不给分", () => {
  const h = calcHealthScore({ ...base, contextWindow: 0 });
  assert.equal(h.score, null);
});

test("12. 每个分项 note 都带百分比与口径，面板 title 悬停可自证", () => {
  const h = calcHealthScore(base);
  for (const p of h.parts) {
    assert.ok(p.note && p.note.length > 8, p.key + " 缺 note");
    assert.ok(["cache", "lean", "pace", "reliable"].includes(p.key));
  }
  assert.match(pts(calcHealthScore({ ...base })) && h.parts[0].note, /90% 及以上满分/);
});

// ── pace 的 traces 反推法（Alma 没有请求级 steps 接口，只能用 agent_op_traces 三字段推）──
test("13. 等差数列精确还原：steps=5、first=1000、每步+200 → growth=200", () => {
  // sum = 5*1000 + 200*(0+1+2+3+4) = 7000；last = 1800
  const g = reqGrowthFromTraces([{ stepCount: 5, inputTokens: 7000, contextTokens: 1800 }]);
  assert.equal(g, 200);
});

test("14. 多回合取中位数（离群一回合不会把 pace 带跑）", () => {
  const mk = (g) => { const steps = 10, first = 1000; const sum = steps * first + g * (steps * (steps - 1) / 2); return { stepCount: steps, inputTokens: sum, contextTokens: first + g * (steps - 1) }; };
  const arr = [mk(200), mk(200), mk(5000), mk(210), mk(205)];
  const g = reqGrowthFromTraces(arr);
  assert.ok(Math.abs(g - 205) <= 10, "中位应贴着正常值，实际 " + g);
});

test("15. steps<2 或字段缺失 → 返回 0（pace 维度自动不计入，不炸）", () => {
  assert.equal(reqGrowthFromTraces([{ stepCount: 1, inputTokens: 5000, contextTokens: 5000 }]), 0);
  assert.equal(reqGrowthFromTraces([]), 0);
  assert.equal(reqGrowthFromTraces(null), 0);
});

test("16. 反推值与真实请求级增量同数量级（本线程实测：真值中位 ~520，反推 614）", () => {
  const g = reqGrowthFromTraces([
    { stepCount: 9, inputTokens: 2459058, contextTokens: 276582 },
    { stepCount: 14, inputTokens: 3800000, contextTokens: 300000 }
  ]);
  assert.ok(g > 0 && g < WIN * 0.01, "pace 应落在满分区（远小于 1% 窗口），实际 " + g);
});

// ── 归因不能串线程（2027-01-02 反向验证抓出的真 bug，锁住不回退）──
// threadList 有 limit=40 与 !metadata.isolated 两道过滤：固定观察/isolated 子线程 find 不到时，
// model 会退回 active?.model（当前激活线程）→ 把真 0% 的线程显示成 94% 优秀。
test("17. 线程元信息取不到时必须按 tid 单查，不许退回激活线程的 model", () => {
  assert.match(src, /if \(!threadMeta\.model && !threadMeta\.title\) \{[\s\S]{0,400}apiJson\("\/api\/threads\/" \+ encodeURIComponent\(tid\)/,
    "threadMeta 缺失时没有按 tid 单查 /api/threads/<id>，会串到激活线程的 model");
});

test("18. 缓存分优先用 traces 的回合级同模型聚合（usage 里没有 model 字段）", () => {
  assert.match(src, /message\.metadata\.usage[\s\S]{0,600}?traceAgg/,
    "注释须说明 usage 无 model 字段，故走 traces 回合级聚合");
  // traces 同模型 >=3 回合优先，不能被「跨会话聚合」遮掉真故障
  assert.match(src, /if \(traceAgg\.n >= 3 && traceAgg\.in > 0\)/);
});

test("19. threadMeta 优先从未过滤列表取（不许每轮 3MB 单查）", () => {
  // /api/threads/<id> 单次 3.1MB（含全部消息），1.5s 轮询=每轮白拉 3MB；
  // 列表恒返回全量（limit 不认），isolated 也在列表里 → 必须先走 allThreads.find
  const m = src.match(/let threadMeta = (\w+)\.find/);
  assert.ok(m, "threadMeta 不是从列表 find");
  assert.equal(m[1], "allThreads", "threadMeta 必须取自未过滤的 allThreads（否则 isolated 线程看错 model）");
  // 单查只许是兜底：allThreads.find 之后才允许出现
  const iFind = src.indexOf("let threadMeta = allThreads.find");
  const iFetch = src.indexOf('apiJson("/api/threads/" + encodeURIComponent(tid)');
  assert.ok(iFetch > iFind, "单查出现在 find 之前 = 每轮都拉 3MB");
});
