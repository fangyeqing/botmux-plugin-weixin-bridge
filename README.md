# Botmux Weixin Bridge

个人微信的 Botmux Host Service 插件。通过腾讯 iLink 接收文字私聊，提交到
Botmux 异步任务 API，再把最终文字结果发回微信。支持扫码登录、数字配对、
访问名单、独立会话、持久化队列、重启恢复、CLI 和 Dashboard 管理。

首版范围是**文字私聊**。群聊、图片、语音、视频和文件暂未实现。

## 安装与启动

要求 Botmux 支持 Host Service、Dashboard 页面及插件 settings adapter
（本地验证版本：3.56.0-local-token-metrics）；使用 Node 开发时需 >=22.13。
运行时依赖已经打包在 `dist/`，安装后不需要项目的 `node_modules/`。

```bash
npm ci
npm test
botmux plugin install . --link
botmux plugin enable weixin-bridge
botmux weixin-bridge:configure --bot-id cli_YOUR_BOT_APP_ID
botmux plugin service start weixin-bridge
botmux weixin-bridge:login
```

在 Botmux 控制台进入「插件 → Weixin Bridge」，或打开当前控制台的
`#/plugins/weixin-bridge` 页面。可以选择目标 Bot、修改 API 地址和访问名单，
启动/停止服务，显示登录二维码、输入手机微信显示的数字，并查看消息运行情况。

登录二维码通常约 5 分钟有效，过期后点击重新生成。扫码确认后会自动连接。
命令行登录输出私有 PNG 文件路径；可用本机图片查看器打开。
安装前已创建的 Botmux 会话保留旧插件快照；插件命令请在宿主终端或新会话中执行，
现有会话可以直接使用控制台页面。
若需要数字配对，执行：

```bash
botmux weixin-bridge:verify 123456
botmux weixin-bridge:status
```

**扫码用户自动获得访问权**；其他用户必须显式加入 `allowFrom` 才能调用 Bot。
这些微信用户可以通过所选 Bot 执行其已有能力，请仅加入你愿意授予此访问权的人。

## Botmux API 配置

默认读取本机 Dashboard 端口（未配置时使用 `http://127.0.0.1:7891`），自动读取本机 Dashboard token。
支持其他本机 HTTP 地址或远程 HTTPS 地址。API URL 不可包含用户密码、查询参数或路径。
自定义 API 可在控制台用密码输入框配置 token，或由 CLI 从本地文件读取：

```bash
botmux weixin-bridge:configure --api-url https://botmux.example \
  --bot-id cli_YOUR_BOT_APP_ID --token-file /path/to/token.txt \
  --allow-from user1@im.wechat,user2@im.wechat
```

只允许扫码用户访问时，保持其他访问名单为空。无需把微信 token 填入配置。
改变 API 地址后需要配置对应 token；不会把本机 token 发给远程服务器。

也可连接独立的本机 Core-only Botmux 服务，例如：

```bash
botmux serve --api-only --port 8930 --bot local_weixin --cli traex \
  --working-dir /path/to/project
botmux weixin-bridge:configure --api-url http://127.0.0.1:8930 --bot-id local_weixin
```

该独立服务需要自行启动和管理；插件仅管理微信桥接服务。Core-only API 请保持本机监听。

## 去重与恢复

- iLink 游标和整个接收批次写入同一个原子私有文件，持久化完成后才处理消息。
- 消息 ID 以无损 uint64 字符串处理，按微信账号和发送者去重，保留最近 10,000 个已处理 ID。
- 同一个微信用户按接收顺序执行；不同用户的 Botmux 会话独立，最多并发 4 个用户。
- 会话映射以微信账号、发送者、Botmux API 地址和目标 Bot 共同隔离。
- 在发起任务前持久化完整请求和稳定幂等键。重启或网络丢失后使用同键同内容恢复；
  已获确认的任务只轮询对应 `triggerId`，不会换键重新执行。
- iLink 的 `client_id` 未明确保证服务端幂等。发送中断或确认丢失后标记
  `delivery_unknown`，**不会自动重发**，避免给用户重复回复。
- `no_output`、任务不存在或其他不确定结果会阻塞该用户的后续消息，请先在
  Botmux 控制台核对对应会话。已核对的记录可点击「丢弃」释放队列，或执行
  `botmux weixin-bridge:discard MESSAGE_JOB_ID`。丢弃不会重发或取消已提交的任务。
- 输入队列最多 1,000 个待处理记录；达到上限时停止推进游标，等待处理或人工核对。
- 输出按 UTF-8 字节拆分（每条最多 3,000 字节），超过 30,000 字符时截断并提示。

扫码 token 失效时停止请求，控制台提示重新登录。重新登录同一微信账号保留
现有会话和队列；切换账号前须退出。退出会停止收发，并清除微信凭证、队列和
微信会话映射（Botmux 中已经创建的会话由 Botmux 保留）。

```bash
botmux weixin-bridge:logout
```

## 私有数据与运行方式

插件由 Botmux 内置 service supervisor 管理，默认手动启动。
控制服务只监听 `127.0.0.1:9360`；操作接口需本机私有 bearer token，拒绝浏览器
跨域请求。Dashboard 通过宿主已鉴权的 settings adapter 代理管理操作，不直连控制端口。

私有文件位于 `~/.botmux/plugins/weixin-bridge/private/`，目录权限 0700、文件 0600。
微信 token、context token、API token 和控制 token 不进入公开配置、状态响应或模型输入。
待处理消息正文保存在私有队列中，处理完成后删除正文和 context token。
只有登录期间的二维码图像会交给已鉴权的控制台显示。

`botmux plugin install . --link` 便于本地开发；构建会触发该插件的服务重启。
分发安装包时可运行 `npm pack`，然后用 `botmux plugin install PACKAGE.tgz` 安装。

## 验证和协议来源

```bash
npm test
```

测试覆盖实际 HTTP 模拟扫码/数字配对/接收/派发/查询/回复、uint64、访问控制、
会话隔离、断网幂等、重启恢复、发送确认丢失、队列回压、凭证脱敏和控制端口鉴权。
`validate` 将 `dist/` 复制到临时目录并独立加载，验证无需项目依赖即可运行。

协议经核对腾讯 `@tencent-weixin/openclaw-weixin@2.4.10`（MIT）实现。
该包是 OpenClaw 插件，不能直接安装到 Botmux；此项目独立实现 Host Service 桥接，
只移植无损 JSON ID 扫描器，不依赖 OpenClaw 宿主。固定上游包校验值：

```
sha512-qCN7rFtBK5BO/i5YGEJLdpC/8WQrm0dtPlQ0xNxku4RSyzGaRsiBoLVheU5hgpoOIBvfc5pUwKTktMbROLcIVg==
```

腾讯版权声明和打包依赖许可证见 `THIRD_PARTY_NOTICES`。
正式微信服务的扫码及收发还需要微信账号进行实测，模拟测试不替代真实服务验收。
