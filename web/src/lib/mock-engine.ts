import {
  CHUNK_SIZE,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type DeviceKind,
  type Engine,
  type EngineEvents,
  type FileMeta,
  type FileSink,
  type Peer,
  type PeerId,
  type RelayFile,
  type RoomMode,
  type SinkFactory,
  type Unsubscribe,
} from "@/core/types";
import { animalName } from "@/lib/identity";

/**
 * 假引擎 —— 只为界面开发与预览存在。
 *
 * 实现与真引擎完全相同的 Engine 接口:定时器模拟房间加入、peer 上下线、
 * 直连/中继切换、传输进度与速率波动。真引擎就绪后,只需在
 * engine-context.tsx 里换一行构造函数。
 *
 * 特殊房间码(方便验收错误态):
 *   ZZZZZZ → room_not_found
 *   FFFFFF → room_full
 *
 * URL 演示开关:
 *   ?demo=relay → 进房后由「别的设备」把房间切到上传模式,顺带上传一个文件,
 *                 用来预览远端切模式的告知提示与上传模式界面
 *   ?demo=fail  → 直连打洞失败,预览失败引导
 */

type Handler<K extends keyof EngineEvents> = (payload: EngineEvents[K]) => void;
/** 事件表内部按 unknown 存放,对外通过 on/emit 的泛型收窄 */
type AnyHandler = (payload: never) => void;

function randomCode(): string {
  let out = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
    const idx = Math.floor(Math.random() * ROOM_CODE_ALPHABET.length);
    out += ROOM_CODE_ALPHABET[idx] ?? "A";
  }
  return out;
}

function randomId(): string {
  return Math.random().toString(16).slice(2).padEnd(12, "0");
}

/** 读演示开关(只有假引擎认识它) */
function demoFlag(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("demo") ?? "";
}

function metaOf(file: File, id: number): FileMeta {
  return {
    id,
    name: file.name,
    size: file.size,
    mime: file.type || "application/octet-stream",
    lastModified: file.lastModified,
    chunks: Math.max(1, Math.ceil(file.size / CHUNK_SIZE)),
  };
}

/** 一次模拟传输的运行时状态 */
interface Simulation {
  batchId: string;
  peerId: PeerId;
  files: FileMeta[];
  total: number;
  sent: number;
  /** 基准速率 B/s */
  baseBps: number;
  fileIndex: number;
  fileSent: number;
  sink?: SinkFactory;
  timer: number;
}

/** 一次模拟上传的运行时状态 */
interface Upload {
  uploadId: string;
  file: File;
  sent: number;
  baseBps: number;
  timer: number;
}

const TICK_MS = 100; // 与 PROGRESS_HZ = 10 对齐

/** 假的服务器配额,用来演示「上传失败要显示中文原因」 */
const MOCK_MAX_FILE = 2 * 1024 * 1024 * 1024;

export class MockEngine implements Engine {
  #listeners = new Map<keyof EngineEvents, Set<AnyHandler>>();
  #timers = new Set<number>();
  #sims = new Map<string, Simulation>();
  #peers = new Map<PeerId, Peer>();
  #self: Peer | null = null;
  #room: string | null = null;
  #destroyed = false;

  // ── 上传模式 ──
  #mode: RoomMode = "direct";
  #relayFiles = new Map<string, RelayFile>();
  #uploads = new Map<string, Upload>();

  // ─────────────── 事件 ───────────────

  on<K extends keyof EngineEvents>(
    event: K,
    fn: Handler<K>,
  ): Unsubscribe {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set<AnyHandler>();
      this.#listeners.set(event, set);
    }
    const boxed = fn as AnyHandler;
    set.add(boxed);
    return () => {
      this.#listeners.get(event)?.delete(boxed);
    };
  }

  #emit<K extends keyof EngineEvents>(event: K, payload: EngineEvents[K]): void {
    if (this.#destroyed) return;
    const set = this.#listeners.get(event);
    if (!set) return;
    for (const fn of set) (fn as Handler<K>)(payload);
  }

  #later(fn: () => void, ms: number): void {
    const id = window.setTimeout(() => {
      this.#timers.delete(id);
      if (!this.#destroyed) fn();
    }, ms);
    this.#timers.add(id);
  }

  // ─────────────── 房间 ───────────────

  async createRoom(name: string, kind: DeviceKind): Promise<void> {
    await this.#delay(420);
    this.#enterRoom(randomCode(), name, kind);
  }

  async joinRoom(code: string, name: string, kind: DeviceKind): Promise<void> {
    await this.#delay(520);
    if (code === "ZZZZZZ") {
      this.#emit("room:error", {
        code: "room_not_found",
        message: "房间码不存在,或者已经过期",
      });
      return;
    }
    if (code === "FFFFFF") {
      this.#emit("room:error", {
        code: "room_full",
        message: "这个房间已经有 8 台设备了",
      });
      return;
    }
    this.#enterRoom(code, name, kind);
  }

  leaveRoom(): void {
    this.#clearTimers();
    this.#peers.clear();
    this.#relayFiles.clear();
    this.#mode = "direct";
    this.#room = null;
    this.#self = null;
    this.#emit("room:closed", {});
  }

  #enterRoom(room: string, name: string, kind: DeviceKind): void {
    this.#room = room;
    this.#self = { id: randomId(), name, kind };
    this.#mode = "direct";
    this.#relayFiles.clear();
    this.#emit("room:joined", { room, self: this.#self });
    this.#scheduleGuests();
  }

  /** 模拟其他设备陆续上线,并演示直连 / 中继两种链路 */
  #scheduleGuests(): void {
    const laptop: Peer = {
      id: "b7f2c1a9e004",
      name: animalName("b7f2c1a9e004"),
      kind: "laptop",
    };
    const phone: Peer = {
      id: "3d51aa27c918",
      name: animalName("3d51aa27c918"),
      kind: "phone",
    };
    const tablet: Peer = {
      id: "9e0cc4b1f772",
      name: animalName("9e0cc4b1f772"),
      kind: "tablet",
    };

    const demo = demoFlag();

    // demo=fail:笔记本那条链路打洞失败,用于预览「切到上传模式」的引导
    this.#admit(laptop, 900, demo === "fail" ? "failed" : "direct", 1400);
    this.#admit(phone, 2100, "relayed", 3300);
    this.#admit(tablet, 8200, "direct", 9600);

    // demo=relay:由别的设备把房间切到上传模式,并上传一个文件
    if (demo === "relay") {
      this.#later(() => this.#applyMode("relay", laptop.id), 2600);
      this.#later(() => {
        this.#addRelayFile({
          name: "现场母带-01.wav",
          size: 148_312_064,
          mime: "audio/wav",
          from: laptop.id,
        });
      }, 4200);
      return; // 上传模式下不再演示 P2P 的接收确认流程
    }

    // 中继那台过一会儿打洞成功,切回直连 —— 让徽章的变化被看见
    this.#later(() => {
      if (this.#peers.has(phone.id)) {
        this.#emit("peer:state", { id: phone.id, state: "direct" });
      }
    }, 26_000);

    // 对方发来一段文字
    this.#later(() => {
      if (!this.#peers.has(laptop.id)) return;
      this.#emit("text:received", {
        from: laptop.id,
        id: randomId(),
        body: "https://example.com/design-review-2026",
        at: Date.now(),
      });
    }, 5200);

    // 对方推来一批文件,用于演示接收确认流程
    this.#later(() => {
      if (!this.#peers.has(laptop.id)) return;
      this.#emit("batch:incoming", {
        from: laptop.id,
        batchId: `in-${randomId()}`,
        files: [
          {
            id: 0,
            name: "现场母带-01.wav",
            size: 148_312_064,
            mime: "audio/wav",
            lastModified: Date.now(),
            chunks: Math.ceil(148_312_064 / CHUNK_SIZE),
          },
          {
            id: 1,
            name: "封面-4000px.png",
            size: 8_412_331,
            mime: "image/png",
            lastModified: Date.now(),
            chunks: Math.ceil(8_412_331 / CHUNK_SIZE),
          },
          {
            id: 2,
            name: "曲目单.txt",
            size: 1_204,
            mime: "text/plain",
            lastModified: Date.now(),
            chunks: 1,
          },
        ],
      });
    }, 6400);
  }

  #admit(
    peer: Peer,
    joinAt: number,
    state: "direct" | "relayed" | "failed",
    readyAt: number,
  ): void {
    this.#later(() => {
      this.#peers.set(peer.id, peer);
      this.#emit("peer:joined", { peer });
      this.#emit("peer:state", { id: peer.id, state: "connecting" });
    }, joinAt);
    this.#later(() => {
      if (this.#peers.has(peer.id)) {
        this.#emit("peer:state", { id: peer.id, state });
      }
    }, readyAt);
  }

  // ─────────────── 传输 ───────────────

  async sendFiles(files: File[]): Promise<string> {
    const batchId = `out-${randomId()}`;
    const metas = files.map(metaOf);
    const total = metas.reduce((sum, m) => sum + m.size, 0);
    const targets = [...this.#peers.keys()];
    const peerId = targets[0] ?? "self";

    await this.#delay(300); // 对方确认接收的等待
    this.#startSim({
      batchId,
      peerId,
      files: metas,
      total,
      baseBps: 1.6 * 1024 * 1024,
    });
    return batchId;
  }

  acceptBatch(peerId: PeerId, batchId: string, sink: SinkFactory): void {
    // 真实文件清单由 batch:incoming 带出,这里按同样的清单回放
    const files: FileMeta[] = [
      {
        id: 0,
        name: "现场母带-01.wav",
        size: 148_312_064,
        mime: "audio/wav",
        lastModified: Date.now(),
        chunks: Math.ceil(148_312_064 / CHUNK_SIZE),
      },
      {
        id: 1,
        name: "封面-4000px.png",
        size: 8_412_331,
        mime: "image/png",
        lastModified: Date.now(),
        chunks: Math.ceil(8_412_331 / CHUNK_SIZE),
      },
      {
        id: 2,
        name: "曲目单.txt",
        size: 1_204,
        mime: "text/plain",
        lastModified: Date.now(),
        chunks: 1,
      },
    ];
    this.#startSim({
      batchId,
      peerId,
      files,
      total: files.reduce((s, f) => s + f.size, 0),
      baseBps: 24 * 1024 * 1024,
      sink,
    });
  }

  rejectBatch(_peerId: PeerId, batchId: string): void {
    this.#stopSim(batchId);
  }

  cancelBatch(batchId: string): void {
    const sim = this.#sims.get(batchId);
    this.#stopSim(batchId);
    if (sim) {
      this.#emit("batch:failed", {
        batchId,
        peerId: sim.peerId,
        reason: "已取消",
      });
    }
  }

  sendText(body: string): void {
    // 假引擎里文本立即「送达」,不产生额外事件;UI 侧自行落本地消息流
    void body;
  }

  // ─────────────── 上传模式 ───────────────

  setMode(mode: RoomMode): void {
    if (mode === this.#mode) return;
    // 真服务器会广播回来,这里直接回放,`by` 是自己
    this.#applyMode(mode, this.#self?.id ?? "self");
  }

  /** 落实模式切换:按 PROTOCOL.md §8.2,进行中的传输一律取消 */
  #applyMode(mode: RoomMode, by: PeerId): void {
    if (mode === this.#mode) return;
    this.#mode = mode;
    for (const batchId of [...this.#sims.keys()]) this.#stopSim(batchId);
    for (const uploadId of [...this.#uploads.keys()]) this.cancelUpload(uploadId);
    this.#emit("mode:changed", { mode, by });
  }

  uploadFile(file: File): string {
    const uploadId = `up-${randomId()}`;

    if (this.#mode !== "relay") {
      this.#fail(uploadId, "房间现在是直连模式,不接受上传");
      return uploadId;
    }
    if (file.size > MOCK_MAX_FILE) {
      this.#fail(uploadId, "单个文件不能超过 2 GB,服务器拒绝了这次上传");
      return uploadId;
    }

    const upload: Upload = {
      uploadId,
      file,
      sent: 0,
      baseBps: 2.4 * 1024 * 1024,
      timer: 0,
    };

    upload.timer = window.setInterval(() => {
      const jitter = 0.7 + Math.random() * 0.6;
      const bps = upload.baseBps * jitter;
      upload.sent = Math.min(file.size, upload.sent + (bps * TICK_MS) / 1000);

      this.#emit("relay:progress", {
        uploadId,
        sent: Math.round(upload.sent),
        total: file.size,
        bps: Math.round(bps),
      });

      if (upload.sent >= file.size) {
        this.cancelUpload(uploadId); // 只是停表,下面立刻广播落地
        this.#addRelayFile({
          name: file.name,
          size: file.size,
          mime: file.type || "application/octet-stream",
          from: this.#self?.id ?? "self",
        });
      }
    }, TICK_MS);

    this.#uploads.set(uploadId, upload);
    return uploadId;
  }

  cancelUpload(uploadId: string): void {
    const upload = this.#uploads.get(uploadId);
    if (!upload) return;
    window.clearInterval(upload.timer);
    this.#uploads.delete(uploadId);
  }

  removeRelayFile(id: string): void {
    if (!this.#relayFiles.delete(id)) return;
    // 真服务器会把删除广播回来(包括操作者本人),这里照样回放
    this.#emit("relay:removed", { id, by: this.#self?.id ?? "self" });
  }

  relayDownloadUrl(id: string): string {
    return `/api/rooms/${this.#room ?? "MOCK"}/files/${id}?token=mock-token`;
  }

  #addRelayFile(init: Omit<RelayFile, "id" | "at">): void {
    const file: RelayFile = { ...init, id: `rf-${randomId()}`, at: Date.now() };
    this.#relayFiles.set(file.id, file);
    this.#emit("relay:added", { file });
  }

  /** 上传失败要有中文原因;异步发出,好让调用方先拿到 uploadId */
  #fail(uploadId: string, reason: string): void {
    this.#later(() => this.#emit("relay:failed", { uploadId, reason }), 240);
  }

  #startSim(init: {
    batchId: string;
    peerId: PeerId;
    files: FileMeta[];
    total: number;
    baseBps: number;
    sink?: SinkFactory;
  }): void {
    const sim: Simulation = {
      ...init,
      sent: 0,
      fileIndex: 0,
      fileSent: 0,
      timer: 0,
    };
    let currentSink: Promise<FileSink> | null = null;
    let sinkFileId = -1;

    sim.timer = window.setInterval(() => {
      // 速率在基准值上下 ±35% 抖动,模拟真实链路
      const jitter = 0.65 + Math.random() * 0.7;
      const bps = sim.baseBps * jitter;
      const step = Math.min((bps * TICK_MS) / 1000, sim.total - sim.sent);
      sim.sent += step;

      let remaining = step;
      while (remaining > 0 && sim.fileIndex < sim.files.length) {
        const file = sim.files[sim.fileIndex]!;
        const take = Math.min(remaining, file.size - sim.fileSent);
        sim.fileSent += take;
        remaining -= take;

        if (sim.sink && sinkFileId !== file.id) {
          sinkFileId = file.id;
          currentSink = sim.sink(file);
        }
        // 真的把字节写进 sink,这样 FSA / Blob 两条落盘路径都能被验证
        if (currentSink && take > 0) {
          const offset = Math.round(sim.fileSent - take);
          const payload = new Uint8Array(Math.round(take));
          void currentSink
            .then((s) => s.write(payload, offset))
            .catch(() => undefined);
        }

        this.#emit("file:progress", {
          batchId: sim.batchId,
          peerId: sim.peerId,
          fileId: file.id,
          received: Math.round(sim.fileSent),
          total: file.size,
        });

        if (sim.fileSent >= file.size) {
          const done = currentSink;
          if (done) void done.then((s) => s.close()).catch(() => undefined);
          currentSink = null;
          sim.fileIndex += 1;
          sim.fileSent = 0;
        }
      }

      this.#emit("batch:progress", {
        batchId: sim.batchId,
        peerId: sim.peerId,
        sent: Math.round(sim.sent),
        total: sim.total,
        bps: Math.round(bps),
      });

      if (sim.sent >= sim.total) {
        this.#stopSim(sim.batchId);
        this.#emit("batch:done", {
          batchId: sim.batchId,
          peerId: sim.peerId,
        });
      }
    }, TICK_MS);

    this.#sims.set(sim.batchId, sim);
  }

  #stopSim(batchId: string): void {
    const sim = this.#sims.get(batchId);
    if (!sim) return;
    window.clearInterval(sim.timer);
    this.#sims.delete(batchId);
  }

  // ─────────────── 生命周期 ───────────────

  #delay(ms: number): Promise<void> {
    return new Promise((resolve) => this.#later(resolve, ms));
  }

  #clearTimers(): void {
    for (const id of this.#timers) window.clearTimeout(id);
    this.#timers.clear();
    for (const batchId of [...this.#sims.keys()]) this.#stopSim(batchId);
    for (const uploadId of [...this.#uploads.keys()]) this.cancelUpload(uploadId);
  }

  destroy(): void {
    this.#clearTimers();
    this.#destroyed = true;
    this.#listeners.clear();
  }

  /** 仅假引擎有:当前房间码,便于调试 */
  get room(): string | null {
    return this.#room;
  }
}
