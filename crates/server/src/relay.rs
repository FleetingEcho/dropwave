//! 上传中转模式(PROTOCOL.md §8)。
//!
//! 两块内容:
//! - [`RelayStore`] —— 落盘目录 + 配额记账 + 清理。房间元数据仍归 [`crate::room::Hub`]。
//! - HTTP 处理器 —— 上传 / 下载 / 删除,全程流式,任何时候都不把整个文件读进内存。
//!
//! 安全约束(§8.7):**客户端提供的文件名绝不参与路径构造**。磁盘上的文件名
//! 一律是服务器生成的 32 位 hex id,原始文件名只作为内存里的元数据存在。

use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures::StreamExt;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::AppState;
use crate::proto::{ErrorCode, RelayFile, RoomMode};
use crate::room::mask;

// ─────────────────────────── 常量与配置 ───────────────────────────

/// 落盘目录环境变量。
pub const ENV_DIR: &str = "DROPWAVE_UPLOAD_DIR";
/// 单文件上限环境变量。
pub const ENV_MAX_FILE: &str = "DROPWAVE_MAX_FILE";
/// 单房间上限环境变量。
pub const ENV_MAX_ROOM: &str = "DROPWAVE_MAX_ROOM";
/// 全局上限环境变量。
pub const ENV_MAX_TOTAL: &str = "DROPWAVE_MAX_TOTAL";

/// 默认落盘目录。
pub const DEFAULT_DIR: &str = "./data/uploads";
/// 单文件默认上限:2 GiB。
pub const DEFAULT_MAX_FILE: u64 = 2 * 1024 * 1024 * 1024;
/// 单房间默认上限:4 GiB。
pub const DEFAULT_MAX_ROOM: u64 = 4 * 1024 * 1024 * 1024;
/// 全局默认上限:20 GiB。
pub const DEFAULT_MAX_TOTAL: u64 = 20 * 1024 * 1024 * 1024;

/// 上传时携带文件名的请求头(URL 编码)。
pub const HDR_FILENAME: &str = "x-dropwave-filename";
/// 上传时携带 MIME 的请求头。
pub const HDR_MIME: &str = "x-dropwave-mime";
/// 上传 / 删除的凭据请求头。
pub const HDR_TOKEN: &str = "x-dropwave-token";

/// 文件名元数据的长度上限(字符数)。超出截断,只影响展示。
const MAX_NAME_CHARS: usize = 255;
/// MIME 元数据的长度上限。
const MAX_MIME_LEN: usize = 128;
/// 下载时每次读取的块大小。
const READ_CHUNK: usize = 64 * 1024;
/// MIME 缺省值。
const DEFAULT_MIME: &str = "application/octet-stream";

/// 三档配额上限。
#[derive(Debug, Clone, Copy)]
pub struct RelayLimits {
    pub max_file: u64,
    pub max_room: u64,
    pub max_total: u64,
}

impl Default for RelayLimits {
    fn default() -> Self {
        Self {
            max_file: DEFAULT_MAX_FILE,
            max_room: DEFAULT_MAX_ROOM,
            max_total: DEFAULT_MAX_TOTAL,
        }
    }
}

impl RelayLimits {
    /// 从环境变量读取,缺失或非法则用默认值。
    pub fn from_env() -> Self {
        let read = |key: &str, dflt: u64| {
            std::env::var(key)
                .ok()
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(dflt)
        };
        Self {
            max_file: read(ENV_MAX_FILE, DEFAULT_MAX_FILE),
            max_room: read(ENV_MAX_ROOM, DEFAULT_MAX_ROOM),
            max_total: read(ENV_MAX_TOTAL, DEFAULT_MAX_TOTAL),
        }
    }
}

/// 哪一档配额超了 —— 响应体要如实告诉客户端(§8.6)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaKind {
    File,
    Room,
    Total,
}

impl QuotaKind {
    fn message(self) -> &'static str {
        match self {
            QuotaKind::File => "file exceeds per-file limit",
            QuotaKind::Room => "room exceeds per-room limit",
            QuotaKind::Total => "server exceeds total storage limit",
        }
    }
}

// ─────────────────────────── 存储与配额记账 ───────────────────────────

#[derive(Default)]
struct Usage {
    /// 全局已占用字节(含进行中的上传)。
    total: u64,
    /// 每房间已占用字节。
    per_room: HashMap<String, u64>,
}

/// 落盘目录 + 配额记账。
///
/// 记账采用「预留 → 提交 / 释放」模型:上传过程中边写边预留,
/// 一旦超限立刻失败;失败或中断时由 RAII guard 释放并删除半截文件。
pub struct RelayStore {
    dir: PathBuf,
    limits: RelayLimits,
    usage: Mutex<Usage>,
}

impl RelayStore {
    /// 显式构造(测试用)。**不做任何磁盘 IO**。
    pub fn new(dir: impl Into<PathBuf>, limits: RelayLimits) -> Arc<Self> {
        Arc::new(Self {
            dir: dir.into(),
            limits,
            usage: Mutex::new(Usage::default()),
        })
    }

    /// 从环境变量构造。**不做任何磁盘 IO** —— 目录创建与清空由
    /// [`RelayStore::purge_all`] 在进程启动时显式完成。
    pub fn from_env() -> Arc<Self> {
        let dir = std::env::var(ENV_DIR).unwrap_or_else(|_| DEFAULT_DIR.to_string());
        Self::new(dir, RelayLimits::from_env())
    }

    pub fn dir(&self) -> &FsPath {
        &self.dir
    }

    pub fn limits(&self) -> RelayLimits {
        self.limits
    }

    /// 磁盘路径。`id` 必须先经 [`valid_id`] 校验。
    pub fn path(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    /// 进程启动时清空整个上传目录(§8.7 第 3 条)——
    /// 上一次进程崩溃留下的孤儿文件只能在这里回收。
    pub fn purge_all(&self) -> std::io::Result<usize> {
        std::fs::create_dir_all(&self.dir)?;
        let mut n = 0usize;
        for entry in std::fs::read_dir(&self.dir)? {
            let entry = entry?;
            let path = entry.path();
            let removed = if entry.file_type().is_ok_and(|t| t.is_dir()) {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_file(&path)
            };
            match removed {
                Ok(()) => n += 1,
                // 单个残留删不掉不该拦住启动,记日志继续
                Err(err) => tracing::warn!(%err, "启动清理:无法删除残留条目"),
            }
        }
        let mut u = self.usage.lock();
        u.total = 0;
        u.per_room.clear();
        Ok(n)
    }

    /// 预留 `n` 字节。任一档超限即失败,且不改变记账。
    fn reserve(&self, code: &str, n: u64) -> Result<(), QuotaKind> {
        let mut u = self.usage.lock();
        let room = u.per_room.get(code).copied().unwrap_or(0);
        if u.total.saturating_add(n) > self.limits.max_total {
            return Err(QuotaKind::Total);
        }
        if room.saturating_add(n) > self.limits.max_room {
            return Err(QuotaKind::Room);
        }
        u.total += n;
        u.per_room.insert(code.to_string(), room + n);
        Ok(())
    }

    /// 释放 `n` 字节。释放量被房间余额夹住,避免重复释放把全局计数打穿。
    fn release(&self, code: &str, n: u64) {
        if n == 0 {
            return;
        }
        let mut u = self.usage.lock();
        let Some(room) = u.per_room.get_mut(code) else {
            return;
        };
        let take = n.min(*room);
        *room -= take;
        if *room == 0 {
            u.per_room.remove(code);
        }
        u.total = u.total.saturating_sub(take);
    }

    /// 房间销毁:整房清账。
    fn release_room(&self, code: &str) {
        let mut u = self.usage.lock();
        if let Some(n) = u.per_room.remove(code) {
            u.total = u.total.saturating_sub(n);
        }
    }

    /// 删除一个已完成的文件(不动记账)。
    fn unlink(&self, id: &str) {
        if !valid_id(id) {
            return;
        }
        if let Err(err) = std::fs::remove_file(self.path(id))
            && err.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(%err, "删除中转文件失败");
        }
    }

    /// 删除一个文件并释放其配额。
    pub fn drop_file(&self, code: &str, file: &RelayFile) {
        self.unlink(&file.id);
        self.release(code, file.size);
    }

    /// 房间销毁时删除其全部文件并整房清账(§8.7 第 1 条)。
    pub fn drop_room(&self, code: &str, files: &[RelayFile]) {
        for f in files {
            self.unlink(&f.id);
        }
        self.release_room(code);
        if !files.is_empty() {
            tracing::info!(room = %mask(code), count = files.len(), "房间销毁,已删除中转文件");
        }
    }

    /// 当前已占用字节(全局 / 指定房间),观测与测试用。
    pub fn usage(&self, code: Option<&str>) -> u64 {
        let u = self.usage.lock();
        match code {
            Some(c) => u.per_room.get(c).copied().unwrap_or(0),
            None => u.total,
        }
    }
}

/// 未提交的上传:析构即删半截文件 + 释放已预留配额(§8.7 第 4 条)。
///
/// 不依赖 happy path —— 早退、`?`、panic、客户端断连都会走到这里。
struct UploadGuard {
    store: Arc<RelayStore>,
    code: String,
    id: String,
    reserved: u64,
    committed: bool,
}

impl Drop for UploadGuard {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        self.store.unlink(&self.id);
        self.store.release(&self.code, self.reserved);
        tracing::debug!(room = %mask(&self.code), "上传未完成,已清理半截文件");
    }
}

// ─────────────────────────── 小工具 ───────────────────────────

/// 服务器生成的文件 id 形状:32 个小写 hex。用于挡住路径穿越。
pub fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 生成一个文件 id。
fn gen_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// 当前 Unix 毫秒时间戳。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// RFC 3986 unreserved 字符集。
fn is_unreserved(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~')
}

/// 百分号编码(用于 `filename*=UTF-8''…`)。
pub fn pct_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if is_unreserved(b) {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

/// 百分号解码。非法转义原样保留,不报错(文件名只是元数据,不值得为它失败)。
pub fn pct_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 清洗文件名元数据:去掉控制字符与路径分隔符,截断长度。
///
/// 注意这**不是**安全边界 —— 安全边界是「压根不用它拼路径」。
/// 这里只是避免脏字符串污染日志与前端展示。
pub fn sanitize_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if c == '/' || c == '\\' { '_' } else { c })
        .take(MAX_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "unnamed".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 清洗 MIME:只留可见 ASCII,截断长度,空则用缺省值。
fn sanitize_mime(raw: &str) -> String {
    let s: String = raw
        .chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .take(MAX_MIME_LEN)
        .collect();
    let s = s.trim();
    if s.is_empty() {
        DEFAULT_MIME.to_string()
    } else {
        s.to_string()
    }
}

/// 解析单段 `Range: bytes=…`,返回闭区间 `[start, end]`。
///
/// 只支持单段(多段 multipart/byteranges 对本场景没有意义)。
/// 返回 `None` 表示语法无法识别 —— 按 RFC 9110 应忽略 Range 当作 200 处理。
/// 返回 `Some(Err(()))` 表示语法正确但不可满足 → 416。
#[allow(clippy::result_unit_err)]
pub fn parse_range(raw: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = raw.trim().strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    if a.is_empty() {
        // bytes=-N —— 最后 N 字节
        let n: u64 = b.parse().ok()?;
        if n == 0 || size == 0 {
            return Some(Err(()));
        }
        let n = n.min(size);
        return Some(Ok((size - n, size - 1)));
    }
    let start: u64 = a.parse().ok()?;
    let end = if b.is_empty() {
        size.saturating_sub(1)
    } else {
        b.parse::<u64>().ok()?.min(size.saturating_sub(1))
    };
    if size == 0 || start >= size || start > end {
        return Some(Err(()));
    }
    Some(Ok((start, end)))
}

/// 统一的 JSON 错误响应。
fn fail(status: StatusCode, code: ErrorCode, message: impl Into<String>) -> Response {
    let body = json!({ "code": code, "message": message.into() });
    (status, axum::Json(body)).into_response()
}

/// 房间码规范化:与 WebSocket 侧一致,trim + 大写。
fn norm_code(code: &str) -> String {
    code.trim().to_ascii_uppercase()
}

/// 从请求头取 token。
fn header_token(headers: &HeaderMap) -> Option<&str> {
    headers.get(HDR_TOKEN).and_then(|v| v.to_str().ok())
}

// ─────────────────────────── HTTP 处理器 ───────────────────────────

/// 下载用的查询参数(`<a download>` 无法自定义请求头,只能走 query)。
#[derive(Debug, Deserialize)]
pub struct TokenQuery {
    pub token: Option<String>,
}

/// 失败后「吞掉」剩余请求体的上限:字节数与时长,先到者为准。
///
/// 为什么要吞:失败时连接的接收缓冲里还压着客户端正在推的数据,直接关闭会触发
/// RST,客户端多半读不到我们精心准备的 413 —— 只会看到「连接被重置」。
/// 上限保证不会为一个恶意的超大上传白烧带宽(超限后直接断,由客户端自己面对 RST)。
const DRAIN_LIMIT: u64 = 8 * 1024 * 1024;
const DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// 丢弃剩余请求体,不落盘、不占内存(每块读完即丢)。
async fn drain(stream: &mut axum::body::BodyDataStream) {
    let fut = async {
        let mut seen = 0u64;
        while let Some(Ok(chunk)) = stream.next().await {
            seen += chunk.len() as u64;
            if seen >= DRAIN_LIMIT {
                break;
            }
        }
    };
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, fut).await;
}

/// `POST /api/rooms/{code}/files` —— 裸字节流上传,流式写盘(§8.5)。
pub async fn upload(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let mut stream = body.into_data_stream();
    let resp = run_upload(&state, &code, &headers, &mut stream).await;
    if resp.status() != StatusCode::OK {
        drain(&mut stream).await;
    }
    resp
}

async fn run_upload(
    state: &Arc<AppState>,
    code: &str,
    headers: &HeaderMap,
    stream: &mut axum::body::BodyDataStream,
) -> Response {
    let code = norm_code(code);
    let hub = &state.hub;
    let store = hub.relay_store().clone();
    let limits = store.limits();

    // ── 鉴权(§8.4)──
    let Some(token) = header_token(headers) else {
        return fail(StatusCode::FORBIDDEN, ErrorCode::Forbidden, "missing token");
    };
    let Some(peer) = hub.verify_token(&code, token) else {
        return fail(
            StatusCode::FORBIDDEN,
            ErrorCode::Forbidden,
            "invalid token for this room",
        );
    };

    // ── 模式校验(§8.2:非 relay 模式不接受上传)──
    match hub.room_mode(&code) {
        None => {
            return fail(
                StatusCode::NOT_FOUND,
                ErrorCode::RoomNotFound,
                "room not found",
            );
        }
        Some(RoomMode::Direct) => {
            return fail(
                StatusCode::CONFLICT,
                ErrorCode::BadRequest,
                "room is not in relay mode",
            );
        }
        Some(RoomMode::Relay) => {}
    }

    // ── Content-Length 预检:能提前失败就别浪费带宽 ──
    // 但绝不只信它,客户端完全可以撒谎,真正的把关在下面的边写边算。
    if let Some(declared) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
    {
        if declared > limits.max_file {
            return quota_response(QuotaKind::File);
        }
        if declared > limits.max_room {
            return quota_response(QuotaKind::Room);
        }
        if declared > limits.max_total {
            return quota_response(QuotaKind::Total);
        }
    }

    let name = sanitize_name(&pct_decode(
        headers
            .get(HDR_FILENAME)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
    ));
    let mime = sanitize_mime(
        headers
            .get(HDR_MIME)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
    );

    let id = gen_id();
    if let Err(err) = tokio::fs::create_dir_all(store.dir()).await {
        tracing::error!(%err, "无法创建上传目录");
        return fail(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::BadRequest,
            "storage unavailable",
        );
    }

    // guard 必须先于 file 声明:局部变量按声明逆序析构,
    // 这样 guard 删文件时文件句柄已经关掉了。
    let mut guard = UploadGuard {
        store: store.clone(),
        code: code.clone(),
        id: id.clone(),
        reserved: 0,
        committed: false,
    };

    let file = match tokio::fs::File::create(store.path(&id)).await {
        Ok(f) => f,
        Err(err) => {
            tracing::error!(%err, "无法创建上传文件");
            return fail(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::BadRequest,
                "storage unavailable",
            );
        }
    };
    let mut writer = tokio::io::BufWriter::new(file);

    // ── 流式写盘:每块都先记账再落盘,超限立即中断 ──
    let mut written: u64 = 0;
    while let Some(next) = stream.next().await {
        // §8.3.1:传输途中被切回 direct(或房间没了)要立即中断,别白写下去
        match hub.room_mode(&code) {
            Some(RoomMode::Relay) => {}
            Some(RoomMode::Direct) => {
                return fail(
                    StatusCode::CONFLICT,
                    ErrorCode::BadRequest,
                    "room left relay mode during upload",
                );
            }
            None => {
                return fail(
                    StatusCode::NOT_FOUND,
                    ErrorCode::RoomNotFound,
                    "room disappeared during upload",
                );
            }
        }
        let chunk = match next {
            Ok(c) => c,
            Err(err) => {
                tracing::debug!(%err, "上传流中断");
                return fail(
                    StatusCode::BAD_REQUEST,
                    ErrorCode::BadRequest,
                    "upload stream aborted",
                );
            }
        };
        let n = chunk.len() as u64;
        if n == 0 {
            continue;
        }
        if written.saturating_add(n) > limits.max_file {
            return quota_response(QuotaKind::File);
        }
        if let Err(kind) = store.reserve(&code, n) {
            return quota_response(kind);
        }
        guard.reserved += n;
        if let Err(err) = writer.write_all(&chunk).await {
            tracing::error!(%err, "写盘失败");
            return fail(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::BadRequest,
                "write failed",
            );
        }
        written += n;
    }
    if let Err(err) = writer.flush().await {
        tracing::error!(%err, "落盘 flush 失败");
        return fail(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::BadRequest,
            "write failed",
        );
    }
    drop(writer);

    // 预留的字节数就是最终占用,不需要二次对账。
    let meta = RelayFile {
        id: id.clone(),
        name,
        size: written,
        mime,
        from: peer.clone(),
        at: now_ms(),
    };

    // ── 登记 + 广播。房间此刻可能已销毁或切回 direct,登记失败就让 guard 清理 ──
    match hub.add_file(&code, meta.clone()) {
        Ok(()) => {}
        Err(ErrorCode::RoomNotFound) => {
            return fail(
                StatusCode::NOT_FOUND,
                ErrorCode::RoomNotFound,
                "room disappeared during upload",
            );
        }
        Err(ErrorCode::BadRequest) => {
            return fail(
                StatusCode::CONFLICT,
                ErrorCode::BadRequest,
                "room left relay mode during upload",
            );
        }
        Err(code) => return fail(StatusCode::FORBIDDEN, code, code.message()),
    }
    guard.committed = true;

    tracing::info!(room = %mask(&code), size = written, "中转文件上传完成");
    axum::Json(json!({ "id": meta.id, "name": meta.name, "size": meta.size })).into_response()
}

/// 413:如实告知是哪一档超了(§8.6)。
fn quota_response(kind: QuotaKind) -> Response {
    fail(
        StatusCode::PAYLOAD_TOO_LARGE,
        ErrorCode::QuotaExceeded,
        kind.message(),
    )
}

/// `GET /api/rooms/{code}/files/{id}?token=…` —— 流式回传,支持 Range(§8.5)。
pub async fn download(
    State(state): State<Arc<AppState>>,
    Path((code, id)): Path<(String, String)>,
    Query(q): Query<TokenQuery>,
    headers: HeaderMap,
) -> Response {
    let code = norm_code(&code);
    let hub = &state.hub;

    let Some(token) = q.token.as_deref() else {
        return fail(StatusCode::FORBIDDEN, ErrorCode::Forbidden, "missing token");
    };
    if hub.verify_token(&code, token).is_none() {
        return fail(
            StatusCode::FORBIDDEN,
            ErrorCode::Forbidden,
            "invalid token for this room",
        );
    }
    if !valid_id(&id) {
        return fail(
            StatusCode::NOT_FOUND,
            ErrorCode::RoomNotFound,
            "no such file",
        );
    }
    let Some(meta) = hub.find_file(&code, &id) else {
        return fail(
            StatusCode::NOT_FOUND,
            ErrorCode::RoomNotFound,
            "no such file",
        );
    };

    let store = hub.relay_store();
    let mut file = match tokio::fs::File::open(store.path(&id)).await {
        Ok(f) => f,
        Err(err) => {
            tracing::error!(%err, "打开中转文件失败");
            return fail(
                StatusCode::NOT_FOUND,
                ErrorCode::RoomNotFound,
                "no such file",
            );
        }
    };
    // 以磁盘实际大小为准,元数据只是记录
    let size = match file.metadata().await {
        Ok(m) => m.len(),
        Err(_) => meta.size,
    };

    let range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| parse_range(raw, size));

    let (status, start, len) = match range {
        Some(Ok((s, e))) => (StatusCode::PARTIAL_CONTENT, s, e - s + 1),
        Some(Err(())) => {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{size}"))],
            )
                .into_response();
        }
        None => (StatusCode::OK, 0, size),
    };

    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return fail(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::BadRequest,
            "seek failed",
        );
    }

    let stream = tokio_util::io::ReaderStream::with_capacity(file.take(len), READ_CHUNK);
    let mut resp = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, meta.mime.clone())
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename*=UTF-8''{}", pct_encode(&meta.name)),
        )
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    if status == StatusCode::PARTIAL_CONTENT
        && let Ok(v) = format!("bytes {start}-{}/{size}", start + len - 1).parse()
    {
        resp.headers_mut().insert(header::CONTENT_RANGE, v);
    }
    resp
}

/// `DELETE /api/rooms/{code}/files/{id}` —— 只有上传者本人可删(§8.5)。
pub async fn remove(
    State(state): State<Arc<AppState>>,
    Path((code, id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let code = norm_code(&code);
    let hub = &state.hub;

    let Some(token) = header_token(&headers) else {
        return fail(StatusCode::FORBIDDEN, ErrorCode::Forbidden, "missing token");
    };
    let Some(peer) = hub.verify_token(&code, token) else {
        return fail(
            StatusCode::FORBIDDEN,
            ErrorCode::Forbidden,
            "invalid token for this room",
        );
    };
    if !valid_id(&id) {
        return fail(
            StatusCode::NOT_FOUND,
            ErrorCode::RoomNotFound,
            "no such file",
        );
    }

    match hub.remove_file(&code, &id, &peer) {
        Ok(()) => (StatusCode::OK, axum::Json(json!({ "id": id }))).into_response(),
        Err(ErrorCode::Forbidden) => fail(
            StatusCode::FORBIDDEN,
            ErrorCode::Forbidden,
            "only the uploader may delete this file",
        ),
        Err(code) => fail(StatusCode::NOT_FOUND, code, "no such file"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只有 32 位 hex 才是合法 id —— 挡住 `..` 之类的路径穿越
    #[test]
    fn id_shape_blocks_traversal() {
        assert!(valid_id(&gen_id()));
        assert!(!valid_id(".."));
        assert!(!valid_id("../../etc/passwd"));
        assert!(!valid_id(""));
        assert!(!valid_id(&"z".repeat(32)));
        assert!(!valid_id(&"a".repeat(31)));
        assert!(!valid_id(&"a".repeat(33)));
    }

    /// 百分号编解码往返,含中文与特殊字符
    #[test]
    fn pct_round_trip() {
        for s in ["报告 v2.pdf", "a/b\\c", "空格 & 符号+=%", "plain.txt"] {
            assert_eq!(pct_decode(&pct_encode(s)), s, "{s}");
        }
        assert_eq!(pct_encode("a b"), "a%20b");
        assert_eq!(pct_decode("%E4%B8%AD"), "中");
        // 非法转义原样保留,不 panic
        assert_eq!(pct_decode("100%"), "100%");
        assert_eq!(pct_decode("%zz"), "%zz");
    }

    /// 文件名清洗:去控制字符与分隔符,空则兜底
    #[test]
    fn name_sanitizing() {
        assert_eq!(sanitize_name("../../etc/passwd"), ".._.._etc_passwd");
        assert_eq!(sanitize_name("a\nb\tc"), "abc");
        assert_eq!(sanitize_name("   "), "unnamed");
        assert_eq!(sanitize_name(""), "unnamed");
        assert_eq!(sanitize_name("报告.pdf"), "报告.pdf");
        assert_eq!(sanitize_name(&"x".repeat(400)).chars().count(), 255);
    }

    /// MIME 清洗
    #[test]
    fn mime_sanitizing() {
        assert_eq!(sanitize_mime(""), DEFAULT_MIME);
        assert_eq!(sanitize_mime("text/plain"), "text/plain");
        assert_eq!(sanitize_mime("中文/x"), "/x");
        assert_eq!(sanitize_mime(&"a".repeat(500)).len(), MAX_MIME_LEN);
    }

    /// Range 解析的各种形态
    #[test]
    fn range_parsing() {
        assert_eq!(parse_range("bytes=0-9", 100), Some(Ok((0, 9))));
        assert_eq!(parse_range("bytes=10-", 100), Some(Ok((10, 99))));
        assert_eq!(parse_range("bytes=-10", 100), Some(Ok((90, 99))));
        // end 超过文件尾要夹住
        assert_eq!(parse_range("bytes=90-999", 100), Some(Ok((90, 99))));
        // suffix 超过文件长度 → 整个文件
        assert_eq!(parse_range("bytes=-999", 100), Some(Ok((0, 99))));
        // 起点越界 → 416
        assert_eq!(parse_range("bytes=100-", 100), Some(Err(())));
        assert_eq!(parse_range("bytes=5-3", 100), Some(Err(())));
        // 空文件任何 Range 都不可满足
        assert_eq!(parse_range("bytes=0-0", 0), Some(Err(())));
        // 语法不认识 → 忽略 Range
        assert_eq!(parse_range("items=0-9", 100), None);
        assert_eq!(parse_range("bytes=0-9,20-29", 100), None);
        assert_eq!(parse_range("bytes=abc", 100), None);
    }

    /// 配额记账:预留 / 释放 / 整房清账
    #[test]
    fn quota_accounting() {
        let store = RelayStore::new(
            std::env::temp_dir().join("dropwave-unit-not-touched"),
            RelayLimits {
                max_file: 100,
                max_room: 150,
                max_total: 200,
            },
        );
        assert!(store.reserve("AAA", 100).is_ok());
        assert_eq!(store.usage(Some("AAA")), 100);
        assert_eq!(store.usage(None), 100);
        // 房间上限 150
        assert_eq!(store.reserve("AAA", 51), Err(QuotaKind::Room));
        assert!(store.reserve("AAA", 50).is_ok());
        // 全局上限 200
        assert_eq!(store.reserve("BBB", 51), Err(QuotaKind::Total));
        assert!(store.reserve("BBB", 50).is_ok());
        assert_eq!(store.usage(None), 200);

        store.release("AAA", 150);
        assert_eq!(store.usage(Some("AAA")), 0);
        assert_eq!(store.usage(None), 50);
        // 重复释放不能把全局计数打穿
        store.release("AAA", 150);
        assert_eq!(store.usage(None), 50);

        store.release_room("BBB");
        assert_eq!(store.usage(None), 0);
    }

    /// 启动清理会清空整个目录(§8.7 第 3 条)
    #[test]
    fn purge_all_wipes_dir() {
        let dir = std::env::temp_dir().join(format!("dropwave-purge-{}", now_ms()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("orphan-a"), b"x").unwrap();
        std::fs::write(dir.join("sub").join("orphan-b"), b"y").unwrap();

        let store = RelayStore::new(&dir, RelayLimits::default());
        store.reserve("AAA", 10).unwrap();
        let n = store.purge_all().unwrap();
        assert_eq!(n, 2, "两个顶层条目");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(store.usage(None), 0, "记账也要归零");

        // 目录不存在时会自动创建
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(store.purge_all().unwrap(), 0);
        assert!(dir.is_dir());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
