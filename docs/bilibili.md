# B 站音乐下载（bilibili）

从 B 站（哔哩哔哩）下载音乐音频，支持扫码登录、收藏夹下载、自动元数据匹配、转码 MP3。

## 1. 模块划分

| 模块 | 职责 |
|---|---|
| `lib/bili.js` | B 站 API 客户端（只读接口 + 音频流地址） |
| `lib/bili-accounts.js` | 多账号管理（扫码登录，cookie 保存） |
| `lib/bili-download.js` | 下载队列（解析 → 下载 → 转码 → 入库） |
| `lib/bili-meta.js` | 元数据匹配（网易云搜索打分 + MP3 标签写入） |
| `lib/bili-library.js` | 下载库（记录视频信息 + 落盘文件 + 元数据） |

## 2. 单曲下载流程

```
解析 cid → WBI playurl 取音频流（FLAC/杜比优先，其次 192K/132K/64K）
   → 下载到临时文件（多 CDN 自动容错 + 实时进度）
   → 自动元数据匹配（网易云搜索打分）
   → 可选用户指定歌曲
   → ffmpeg 转 MP3 + 封面 + 歌词标签 + .lrc
   → 写库（data/bili-library.json）
```

## 3. 登录与账号

- 扫码登录：`/api/bili/qr/generate` 生成二维码 → `/api/bili/qr/check` 轮询状态
- cookie 存 `data/bili-accounts.json`，支持多账号切换
- 切换账号 = 把选中账号 cookie 写进 `config.bilibili.cookie`
- 退出只清当前 cookie，记录保留

## 4. 元数据匹配（bili-meta.js）

匹配思路（参考 AprDeci/bili-music）：

1. 视频标题 → 清洗（去掉【官方MV】【4K】等标签）→ 拆「歌名 / 歌手」
2. 到网易云曲库搜索
3. 按「标题相似度 + 歌手命中 + 时长接近」打分，取最高分
4. 顺带拿到封面、歌词、作词/作曲、专辑、曲目号等完整字段

## 5. WBI 签名

B 站接口需要 WBI 签名（前端公开算法），`lib/bili.js` 内置 `MIXIN_TAB` 打乱表，对请求参数做签名。

## 6. 配置（bilibili 段）

```json
{
  "bilibili": {
    "cookie": "",
    "mp3Bitrate": 320,
    "autoMatch": true,
    "downloadSubdir": "B站",
    "folderByFav": true,
    "renameOnMeta": true,
    "useProxy": false
  }
}
```

| 配置项 | 说明 |
|---|---|
| `mp3Bitrate` | 转码 MP3 码率（kbps），0 = 不转码保留原始 m4a/flac |
| `autoMatch` | 下载时自动用网易云搜索匹配元数据 |
| `downloadSubdir` | 下载目录下的子文件夹 |
| `folderByFav` | 收藏夹下载时按「收藏夹名」再分一层 |
| `renameOnMeta` | 改元数据后按「作者 - 标题」重命名 |
| `useProxy` | B 站接口是否走代理（默认直连，B 站对代理 IP 更敏感） |

## 7. 相关 API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/bili/qr/generate` | 生成登录二维码 |
| GET | `/api/bili/qr/check` | 查询扫码状态 |
| GET | `/api/bili/login-status` | 登录状态 |
| GET | `/api/bili/favorites` | 收藏夹列表 |
| GET | `/api/bili/favorites/:mediaId` | 收藏夹内容 |
| GET | `/api/bili/search` | B 站搜索 |
| POST | `/api/bili/download` | 下载 B 站音频 |
| GET | `/api/bili/parse` | 解析视频/音频信息 |
| GET | `/api/bili/library` | 下载库列表 |
| GET | `/api/bili/meta/search` | 元数据搜索匹配 |
| POST | `/api/bili/meta/apply` | 应用元数据 |
| POST | `/api/bili/meta/rematch` | 重新匹配元数据 |
| GET | `/api/bili/tasks` | 下载任务列表 |
