# 24bit.net Provider

## 接口分析

- 搜索一：`POST https://www.24bit.net/api/player/searchOnlineMusicOne`
- 搜索二：`POST https://www.24bit.net/api/player/searchOnlineMusicTwo`
- 请求头：`Content-Type: application/json`、浏览器 `User-Agent`、`Referer: https://www.24bit.net/`；当前实测不需要固定 Token。若服务端要求，会从配置 `twentyFourBit.token` 发送 `Token` 头。
- 请求体：`{"keyword":"歌名 歌手","page":1}`。
- 返回：成功时 `{"status":true,"result":[{"id":"...","cover":"...","name":"...","player":"...","album":"..."}]}`；错误通常是 `{"status":false,"result":{"message":"..."}}`。
- 详情页：
  - `/music/a/:id`：优先 24bit 192kHz
  - `/music/c/:id`：24bit 96kHz
  - `/music/b/:id`：16bit/44kHz
- 详情页是 Next.js RSC HTML。页面数据的 `itemMusic.url` 是第三方音乐 CDN 的临时直链，同时有 `size`、`quality`、`format`、`lrc` 字段。provider 每次解析实时获取，不缓存 CDN URL。
- 当前未发现稳定的固定签名算法；直链有时效性，搜索/详情请求可能受 CDN、Cloudflare 或网络重置影响。代码使用超时、质量回退、错误分类，并把 Base URL、Token、超时、质量做成配置项。

## 项目实现

- provider：`lib/providers/24bit.js`
- 多音源 fallback：`lib/multisource.js`
- 配置默认值：`lib/config.js`
- 当前配置：`data/config.json`
- HTTP 调用：
  - `GET /api/24bit/search?q=歌名%20歌手&page=1`
  - `GET /api/24bit/resolve?id=ID&quality=24bit-192&name=歌名&artist=歌手&album=专辑`
  - `GET /api/config` 可读取脱敏后的 24bit 配置
  - `POST /api/config` 可保存 `twentyFourBit` 对象

## 调用示例

```js
const { makeClient } = require('./lib/providers/24bit');
const client = makeClient({ timeout: 20000, quality: '24bit-192' });
const hits = await client.search('周杰伦 晴天');
const source = await client.resolve(hits[0], '24bit-192');
console.log(source.url, source.format, source.size);
```

启用/调整配置：

```json
{
  "twentyFourBit": {
    "enabled": true,
    "baseUrl": "https://www.24bit.net",
    "quality": "24bit-192",
    "timeout": 20000,
    "token": ""
  },
  "unm": { "sources": ["bodian", "kuwo", "kugou", "qq", "24bit"] }
}
```
