//! 构建脚本:保证 `web/dist` 目录存在。
//!
//! `rust-embed` 的 `#[folder = "..."]` 在目录缺失时会直接编译失败,
//! 而 clean checkout 里 `web/dist` 是构建产物、并不存在。
//! 这里只做「目录不存在就建一个带占位 index.html 的空目录」,
//! **不调用 npm / pnpm** —— 前端构建由前端流程自己负责。

use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let dist = manifest_dir.join("../../web/dist");

    println!("cargo:rerun-if-changed={}", dist.display());

    if !dist.is_dir() {
        std::fs::create_dir_all(&dist).expect("无法创建 web/dist 目录");
    }

    let index = dist.join("index.html");
    if !index.exists() {
        std::fs::write(
            &index,
            "<!doctype html>\n<html lang=\"zh\">\n<head><meta charset=\"utf-8\">\
             <title>DropWave</title></head>\n<body>\
             <p>前端尚未构建,请在 web/ 目录执行 <code>npm run build</code>。</p>\
             </body>\n</html>\n",
        )
        .expect("无法写入占位 index.html");
    }
}
