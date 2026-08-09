/**
 * 引擎纯逻辑单测(vitest)。
 *
 * 这里只测不依赖浏览器 API 的部分:帧编解码、乱序重组窗口、背压状态机、
 * 速率计、polite 判定等。涉及 RTCPeerConnection / Worker / FSA 的路径靠
 * 端到端手工验证覆盖。
 */

import { expect, test } from "vitest";
import {
  decodeCtrl,
  decodeFrame,
  encodeCtrl,
  encodeFrame,
} from "../protocol";
import { classifyStats, isPolite, parseDataLabel } from "../peer";
import { ReorderWindow } from "../reorder";
import { BackpressureController, RateMeter, Throttle } from "../flow";
import { suffixName } from "../sink";
import { Emitter } from "../emitter";
import { CHUNK_SIZE, FLAG_LAST_CHUNK } from "../types";

function ok(cond: boolean, msg: string): void {
  expect(cond, msg).toBe(true);
}

function eq<T>(actual: T, expected: T, msg: string): void {
  expect(actual, msg).toStrictEqual(expected);
}

// ─────────────────────────── 帧编解码 ───────────────────────────

test("帧编解码 round-trip", () => {
  const payload = new Uint8Array([1, 2, 3, 250, 255, 0]);
  const buf = encodeFrame(7, 123456, FLAG_LAST_CHUNK, payload);
  eq(buf.byteLength, 12 + payload.byteLength, "帧总长");

  const frame = decodeFrame(buf);
  ok(frame !== null, "应能解出帧");
  if (!frame) return;
  eq(frame.fileId, 7, "fileId");
  eq(frame.chunkIndex, 123456, "chunkIndex");
  eq(frame.flags, FLAG_LAST_CHUNK, "flags");
  eq(frame.last, true, "last 标志");
  eq(frame.payload.byteLength, payload.byteLength, "payload 长度");
  for (let i = 0; i < payload.length; i++) {
    eq(frame.payload[i], payload[i], `payload[${i}]`);
  }
});

test("帧头是小端", () => {
  const buf = encodeFrame(0x01020304, 0, 0, new Uint8Array(0));
  const bytes = new Uint8Array(buf);
  eq(bytes[0], 0x04, "最低位字节在前");
  eq(bytes[3], 0x01, "最高位字节在后");
});

test("空 payload 与 u32 边界值", () => {
  const buf = encodeFrame(0xffffffff, 0xffffffff, 0, new Uint8Array(0));
  const frame = decodeFrame(buf);
  ok(frame !== null, "应能解出帧");
  if (!frame) return;
  eq(frame.fileId, 0xffffffff, "fileId 上界");
  eq(frame.chunkIndex, 0xffffffff, "chunkIndex 上界");
  eq(frame.payload.byteLength, 0, "空 payload");
});

test("非法 flags 被拒绝", () => {
  const buf = encodeFrame(1, 1, 0x2, new Uint8Array([9]));
  eq(decodeFrame(buf), null, "保留位置 1 应丢弃");
  const buf2 = encodeFrame(1, 1, 0x80000000, new Uint8Array([9]));
  eq(decodeFrame(buf2), null, "最高位置 1 应丢弃");
  const buf3 = encodeFrame(1, 1, FLAG_LAST_CHUNK, new Uint8Array([9]));
  ok(decodeFrame(buf3) !== null, "仅 LAST_CHUNK 应合法");
});

test("过短的帧与超长 payload 被拒绝", () => {
  eq(decodeFrame(new ArrayBuffer(11)), null, "不足 12 字节");
  const tooBig = encodeFrame(0, 0, 0, new Uint8Array(CHUNK_SIZE + 1));
  eq(decodeFrame(tooBig), null, "payload 超过 CHUNK_SIZE");
});

test("控制消息 round-trip 与校验", () => {
  const msg = encodeCtrl({
    t: "file_complete",
    batchId: "b1",
    fileId: 3,
    hash: "abcd",
  });
  const back = decodeCtrl(msg);
  ok(back !== null && back.t === "file_complete", "应解出 file_complete");
  ok(
    back !== null && back.t === "file_complete" && back.batchId === "b1",
    "batchId 应保留",
  );
  eq(decodeCtrl("{ 不是 json"), null, "非法 JSON");
  eq(decodeCtrl('{"t":"nope"}'), null, "未知判别式");
  eq(decodeCtrl('{"t":"file_start"}'), null, "缺 fileId");
  eq(decodeCtrl('"字符串"'), null, "非对象");
  ok(decodeCtrl('{"t":"ping"}') !== null, "ping 合法");
});

// ─────────────────────────── polite 判定 ───────────────────────────

test("polite 判定按 PeerId 字典序,双方结论互补", () => {
  const a = "0a1b2c";
  const b = "ff00aa";
  eq(isPolite(a, b), true, "较小者是 polite");
  eq(isPolite(b, a), false, "较大者是 impolite");
  ok(isPolite(a, b) !== isPolite(b, a), "双方结论必须互补");
});

test("data 通道标签解析", () => {
  eq(parseDataLabel("data-0"), 0, "data-0");
  eq(parseDataLabel("data-3"), 3, "data-3");
  eq(parseDataLabel("data-4"), null, "超出通道数");
  eq(parseDataLabel("ctrl"), null, "ctrl 不是数据通道");
  eq(parseDataLabel("data-x"), null, "非数字");
});

test("getStats 连接类型判定", () => {
  const relay = new Map<string, unknown>([
    ["p1", { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "L1" }],
    ["L1", { type: "local-candidate", candidateType: "relay" }],
  ]);
  eq(classifyStats(relay), "relayed", "relay 本地候选 ⇒ relayed");

  const direct = new Map<string, unknown>([
    ["p1", { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "L1" }],
    ["L1", { type: "local-candidate", candidateType: "srflx" }],
  ]);
  eq(classifyStats(direct), "direct", "srflx ⇒ direct");

  const none = new Map<string, unknown>([
    ["p1", { type: "candidate-pair", state: "in-progress", localCandidateId: "L1" }],
  ]);
  eq(classifyStats(none), null, "没有 succeeded 对 ⇒ null");
});

// ─────────────────────────── 乱序重组窗口 ───────────────────────────

function chunk(n: number, size = 4): Uint8Array {
  return new Uint8Array(size).fill(n & 0xff);
}

test("乱序重组:顺序到达直接透传", () => {
  const w = new ReorderWindow();
  eq(w.push(0, chunk(0)).length, 1, "0 就绪");
  eq(w.push(1, chunk(1)).length, 1, "1 就绪");
  eq(w.next, 2, "next 前进到 2");
  eq(w.pendingCount, 0, "无缓存");
});

test("乱序重组:空洞填上后一次性交出连续前缀", () => {
  const w = new ReorderWindow();
  eq(w.push(2, chunk(2)).length, 0, "2 先到,前面有洞");
  eq(w.push(3, chunk(3)).length, 0, "3 也缓存");
  eq(w.push(1, chunk(1)).length, 0, "1 仍有洞(缺 0)");
  eq(w.pendingCount, 3, "缓存 3 片");

  const out = w.push(0, chunk(0));
  eq(out.length, 4, "0 到达后 0..3 一起交出");
  eq(out[0]?.[0], 0, "顺序正确:第一片是 0");
  eq(out[1]?.[0], 1, "顺序正确:第二片是 1");
  eq(out[3]?.[0], 3, "顺序正确:第四片是 3");
  eq(w.next, 4, "next = 4");
  eq(w.pendingBytes, 0, "缓存已清空");
});

test("乱序重组:重复与迟到分片被丢弃", () => {
  const w = new ReorderWindow();
  w.push(0, chunk(0));
  eq(w.push(0, chunk(0)).length, 0, "重复的 0 丢弃");
  eq(w.next, 1, "next 不受影响");
  eq(w.push(5, chunk(5)).length, 0, "5 缓存");
  eq(w.push(5, chunk(5)).length, 0, "重复的 5 不重复计入");
  eq(w.pendingCount, 1, "只缓存一份");
});

test("乱序重组:窗口超限降级并释放内存", () => {
  const w = new ReorderWindow(16); // 16 字节上限,4 片 × 4B
  eq(w.push(1, chunk(1)).length, 0, "缓存 1");
  w.push(2, chunk(2));
  w.push(3, chunk(3));
  w.push(4, chunk(4));
  ok(!w.degraded, "刚好 16 字节还没超");
  w.push(5, chunk(5)); // 20 > 16
  ok(w.degraded, "超限后进入降级");
  eq(w.pendingBytes, 0, "降级后缓存清空");
  eq(w.push(0, chunk(0)).length, 0, "降级后一律不再交出数据");
});

// ─────────────────────────── 背压状态机 ───────────────────────────

test("背压:超高水位暂停,降到低水位恢复", () => {
  const log: string[] = [];
  const bp = new BackpressureController(
    () => log.push("pause"),
    () => log.push("resume"),
    100,
    20,
  );
  eq(bp.afterSend(0, 50), false, "50 < 100 不暂停");
  eq(log.length, 0, "无事件");

  eq(bp.afterSend(0, 150), true, "150 > 100 暂停");
  eq(log[0], "pause", "触发 pause");
  eq(bp.afterSend(0, 160), true, "已暂停时再写不重复触发");
  eq(log.length, 1, "pause 只发一次");

  eq(bp.onLow(0), false, "低水位事件恢复");
  eq(log[1], "resume", "触发 resume");
});

test("背压:任一通道阻塞即暂停,全部解除才恢复", () => {
  const log: string[] = [];
  const bp = new BackpressureController(
    () => log.push("pause"),
    () => log.push("resume"),
    100,
    20,
  );
  bp.afterSend(0, 150);
  bp.afterSend(2, 200);
  eq(bp.blockedChannels.length, 2, "两条通道阻塞");
  eq(log.length, 1, "只有一次 pause");

  bp.onLow(0);
  eq(bp.paused, true, "还有 2 号阻塞,保持暂停");
  eq(log.length, 1, "尚未 resume");

  bp.onLow(2);
  eq(bp.paused, false, "全部解除");
  eq(log[1], "resume", "触发 resume");
});

test("背压:通道关闭时 forget 不会永久卡死", () => {
  const log: string[] = [];
  const bp = new BackpressureController(
    () => log.push("pause"),
    () => log.push("resume"),
    100,
    20,
  );
  bp.afterSend(1, 500);
  eq(bp.paused, true, "已暂停");
  bp.forget(1);
  eq(bp.paused, false, "遗忘阻塞通道后恢复");
});

test("背压:reset 清空状态", () => {
  const bp = new BackpressureController(
    () => undefined,
    () => undefined,
    100,
    20,
  );
  bp.afterSend(0, 999);
  bp.reset();
  eq(bp.paused, false, "reset 后不暂停");
  eq(bp.blockedChannels.length, 0, "无阻塞通道");
});

// ─────────────────────────── 速率与节流 ───────────────────────────

test("速率计:窗口内均摊", () => {
  const m = new RateMeter(1000);
  eq(m.bps(0), 0, "无样本时为 0");
  m.add(1000, 0);
  m.add(1000, 500);
  // 区间是 (first.at, now] = (0, 500ms],首样本的 1000 字节在 t=0 那一刻就已
  // 到达,不属于这段区间 —— 只算第二个样本:1000 B / 0.5s = 16000 bit/s。
  // (把首样本也算进来会得到 32000,即修复前系统性高估一倍的那个值。)
  eq(Math.round(m.bps(500)), 16000, "bps 计算");
  // 窗口滑走后旧样本被丢弃
  eq(m.bps(5000), 0, "样本全部过期");
});

test("进度节流到 10Hz", () => {
  const t = new Throttle(10);
  eq(t.tick(0), true, "首次允许");
  eq(t.tick(50), false, "50ms 内被压掉");
  eq(t.tick(50, true), true, "force 必达");
  eq(t.tick(200), true, "间隔足够");
});

// ─────────────────────────── 其它 ───────────────────────────

test("重名文件加序号", () => {
  eq(suffixName("a.txt", 0), "a.txt", "n=0 原样");
  eq(suffixName("a.txt", 1), "a (1).txt", "带扩展名");
  eq(suffixName("README", 2), "README (2)", "无扩展名");
  eq(suffixName(".gitignore", 1), ".gitignore (1)", "前导点不算扩展名");
  eq(suffixName("a.tar.gz", 1), "a.tar (1).gz", "只看最后一个点");
});

test("Emitter 订阅与退订", () => {
  const em = new Emitter<{ hit: { n: number } }>();
  let sum = 0;
  const off = em.on("hit", (p) => {
    sum += p.n;
  });
  em.emit("hit", { n: 3 });
  eq(sum, 3, "收到事件");
  off();
  em.emit("hit", { n: 5 });
  eq(sum, 3, "退订后不再收到");
  eq(em.count("hit"), 0, "监听器已清理");
});

// ─────────────────────── 发送队列(PROTOCOL.md §3.3)───────────────────────

/**
 * 队列语义的可执行规格。
 *
 * 引擎里的实现依赖 SendSession / PeerLink,单测里造不出来;这里把调度规则
 * 抽成同构的最小模型来锁住行为 —— 重点是「同方向串行、反方向不受影响」。
 */
class SendQueueModel {
  active: string | null = null;
  queue: string[] = [];
  readonly log: string[] = [];

  start(batchId: string): void {
    if (this.active !== null) {
      if (!this.queue.includes(batchId)) this.queue.push(batchId);
      return;
    }
    this.active = batchId;
    this.log.push(`offer:${batchId}`);
  }

  finish(): void {
    this.active = null;
    this.drain();
  }

  cancel(batchId: string): void {
    const at = this.queue.indexOf(batchId);
    if (at >= 0) this.queue.splice(at, 1);
    if (this.active === batchId) {
      this.active = null;
      this.drain();
    }
  }

  private drain(): void {
    while (this.active === null && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next === undefined) break;
      this.active = next;
      this.log.push(`offer:${next}`);
    }
  }
}

test("发送队列:同一 peer 同方向串行,不并发 offer", () => {
  const q = new SendQueueModel();
  q.start("b1");
  q.start("b2");
  q.start("b3");
  eq(q.active, "b1", "只有 b1 活跃");
  eq(q.queue.length, 2, "b2/b3 排队");
  eq(q.log.join(","), "offer:b1", "只发出一个 offer_files");

  q.finish();
  eq(q.active, "b2", "b1 结束后 b2 上位");
  q.finish();
  eq(q.active, "b3", "接着是 b3");
  q.finish();
  eq(q.active, null, "全部完成");
  eq(q.log.join(","), "offer:b1,offer:b2,offer:b3", "严格按入队顺序");
});

test("发送队列:取消排队中的批次不影响活跃批次", () => {
  const q = new SendQueueModel();
  q.start("b1");
  q.start("b2");
  q.start("b3");
  q.cancel("b2");
  eq(q.active, "b1", "活跃批次不受影响");
  q.finish();
  eq(q.active, "b3", "b2 已取消,直接跳到 b3");
});

test("发送队列:取消活跃批次会立刻让出通道", () => {
  const q = new SendQueueModel();
  q.start("b1");
  q.start("b2");
  q.cancel("b1");
  eq(q.active, "b2", "b1 取消后 b2 立即上位");
  eq(q.queue.length, 0, "队列已清空");
});

test("发送队列:重复入队同一批次只算一次", () => {
  const q = new SendQueueModel();
  q.start("b1");
  q.start("b2");
  q.start("b2");
  eq(q.queue.length, 1, "b2 不重复入队");
});

test("发送队列:收发方向互不串行", () => {
  // 发送方向排队,不应影响接收方向 —— 双向同时互传是核心需求
  const send = new SendQueueModel();
  const recv = new SendQueueModel();
  send.start("s1");
  send.start("s2");
  recv.start("r1");
  eq(send.active, "s1", "发送方向 s1 活跃");
  eq(recv.active, "r1", "接收方向 r1 同时活跃,未被发送队列阻塞");
  eq(recv.queue.length, 0, "接收方向无排队");
});
