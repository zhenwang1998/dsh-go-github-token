# dsh-go GitHub Token

[English](README.md) · **简体中文**

[![npm](https://img.shields.io/npm/v/dsh-go-github-token.svg)](https://www.npmjs.com/package/dsh-go-github-token)

在手机上存一次 GitHub 个人访问令牌，之后**任何模型、任何对话**都能通过一个 `github_api` 工具调用 GitHub REST API。

这是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 及其手机 App **dsh-go** 的原生插件：令牌在对话详情页「插件」页签的面板里录入，输入框上方不加任何东西，插件也不申请剪贴板或草稿权限；工具本身注册在主机层，所以任何会话、任何 Agent 预设、任何模型都能用。

## 为什么这样设计

- **一个令牌，所有对话。** 令牌以 `GITHUB_TOKEN` 存进本机凭据库（`~/.dsh/.credentials.yaml`，权限 `0600`），不进配置、不进对话记录，新会话无需任何配置就能用。
- **模型看不到密钥。** 模型只看到工具；插件每次调用时实时读取令牌，换令牌立即生效，不需要重启。
- **先校验再保存。** 面板先检查形状，再调 `GET /user`，只有 GitHub 认可的令牌才会存下来。
- **没有令牌就拒发并给出下一步。** 没配置时 `github_api` 不会匿名请求 GitHub（那会悄悄丢掉权限），而是返回一句模型可以直接转告你的提示。

## 环境要求

- DeepSeek Harness `>=0.2.1-rc.2 <0.3.0` 或 `>=0.3.0-alpha.1 <0.4.0`（以 `0.3.0-rc.1` 构建并检查）。
- 需要可输入的面板时：装有原生插件桥的 dsh-go App（存在 `/etc/dsh-app/runtime.json`，桥 `0.4.0`）并支持视图 v2；以 App `1.9.2` 检查。更老的 App 只显示只读面板。
- 在普通 Harness 配置（网页版 / 桌面端）里 `github_api` 工具照常可用，只是没有原生令牌界面；此时请自行把 `GITHUB_TOKEN` 写进凭据库或环境变量。

## 安装

```sh
git clone https://github.com/zane-oc/dsh-go-github-token.git
dsh plugin --profile web add ./dsh-go-github-token
```

安装是把目录链接进 profile，之后不要移动或删除这个克隆目录。npm 上也有官方发布版：

```sh
dsh plugin --profile web add dsh-go-github-token
```

内容与仓库一致：`lib/index.js`、`cordis.patch.yml`、两篇 README、`LICENSE`、`package.json`。新 bundle 在 profile 重新组合时生效；如果面板没有出现，重启一次引擎（dsh-go：「引擎」页 → 重启）。

## 保存令牌

1. 在 GitHub 上建一个 Personal Access Token：classic 勾 `repo`、`read:org`，或 fine-grained 只授权你要用的仓库。
2. 打开对话详情页，切到「插件」页签，点开「GitHub 令牌」（也能从「全部功能」进）。
3. 把令牌粘进输入框，点「保存令牌」。插件用 `GET /user` 校验，通过才保存，保存后输入框自动清空，面板显示「已连接 · 用户名」。
4. 不要把令牌粘进聊天框发送——对话记录不是凭据库。

同一个面板显示四种状态——`已连接`、`令牌已失效`、`已保存，连不上 GitHub`、`未设置`——以及账号、保存位置，还有**本小时还剩多少次 REST 调用**（例如 `4321 / 5000`，附重置时间）。这个数字来自 `GET /rate_limit`（本身不消耗额度），打开面板、保存令牌、点「检测连接」时刷新。输入框上方有「去 GitHub 获取令牌」和「AI 辅助获取令牌」两个入口：前者经确认后用浏览器打开 classic PAT 新建页；后者把一段覆盖完整流程的引导提示词填进输入框（不会自动发送）。输入框下面是「检测连接」和「清除令牌」两个按钮；清除立即生效，按钮上方保留一行影响提示。可编辑输入框需要支持视图 v2 的 dsh-go；更老的 App 上面板会是只读状态页并给出提示。

## 怎么用

存好令牌后直接说就行：

- 「列出 `deepseek-ai/deepseek-harness` 里打开的 PR。」
- 「在我的仓库开一个标题为『Docs: fix install path』的 issue，并指派给我。」
- 「读一下 `owner/repo` 的 `.github/workflows/ci.yml`，讲讲 matrix 在干什么。」
- 「搜一下提到 `dsh-go` 的 issue，总结前五条。」

模型会调用 `github_api`，读 HTTP 状态、解析后的响应体和限流头。

## 工具参考

### `github_api`

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 是 | 以 `/` 开头的 REST 路径，如 `/repos/owner/repo/issues`；也接受完整 `https://api.github.com/…` |
| `method` | 否 | `GET`（默认）、`POST`、`PATCH`、`PUT`、`DELETE`、`HEAD` |
| `query` | 否 | 查询参数，如 `{ "state": "open", "per_page": 10 }` |
| `body` | 否 | `POST` / `PATCH` / `PUT` 的 JSON 请求体 |

返回 `status`、`ok`、解析后的 `data`（非 JSON 响应则返回原始 `text`）、`rateLimit`（`limit`、`remaining`、`used`、`reset`、`resource`）以及分页用的 `link` 头。超过约 24 KB 的响应会截断并提示改用更窄的请求。遇到 `401`、`403`、`404`、`409`、`422`、`429` 会在结果里说明可能原因和下一步。

## 安全说明

- 令牌存在 Harness 凭据库里，不在 `cordis.patch.yml`、不在本仓库、也不在对话记录里。
- 插件完全不申请剪贴板或草稿权限；它唯一见到的令牌就是你亲手粘进面板输入框的那个，保存后立刻清空。
- App 没有密码式输入框，把面板里的令牌输入框当成普通文本框对待：粘贴、保存、结束。
- 「清除令牌」会删掉凭据；之后所有对话里的模型调用都会失败，直到你重新保存。

## 限制

- 同时只支持一个账号（`GITHUB_TOKEN`），多令牌命名版本还没做。
- 只走 REST，未接 GraphQL（用对应的 REST 接口）。
- 只支持 `api.github.com`，不支持 GitHub Enterprise Server。
- 面板显示的是令牌的 core 额度（个人令牌 5000 次/小时）。搜索接口走另一个更小的额度（30 次/分钟），搜索返回 `403`/`429` 是那个额度用完了，不是面板上的数字。
- 只有在主机没有凭据服务时，才会退回读环境变量 `GITHUB_TOKEN` / `GH_TOKEN`。
- 面板输入需要支持视图 v2 的 dsh-go；更老的 App 只有只读状态面板。

## 目录

```
package.json        manifest：dsh.bundle patch + dshGo 原生界面声明
cordis.patch.yml    插入插件那一行
lib/index.js        github_api 注册、令牌处理、面板
```

## 卸载

```sh
dsh plugin --profile web remove dsh-go-github-token
```

想连凭据一起清掉，先在面板点「清除令牌」，再删除克隆目录。

## 许可证

MIT，见 [LICENSE](LICENSE)。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
