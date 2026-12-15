# VPS 采集与协同翻译

这是供单用户自托管的可选扩展。原有服务器只提供同步接口时，可继续正常使用朝夕。桌面端默认关闭领取任务，也不会自动部署服务。安卓端继续通过原有接口读取资料。

服务器按管理员指定的公开来源采集，在电脑关机期间也会排队。服务器不连接模型。桌面端联网后先同步已有译文，再决定是否认领。电脑都关机时不会执行新的翻译。

## 在服务器上准备

使用包含此扩展的源码和与桌面端兼容的 Node.js、pnpm。在仓库根目录安装依赖。将示例复制到仅服务器运行用户可读写的目录，不要将实际配置放进公开仓库。

```sh
pnpm install --frozen-lockfile
mkdir -p "$HOME/.config/zhaoxi"
chmod 700 "$HOME/.config/zhaoxi"
cp docs/intake-coordinator.example.json "$HOME/.config/zhaoxi/collector.json"
chmod 600 "$HOME/.config/zhaoxi/collector.json"
```

编辑复制后的配置。示例中的主题和排除词只用于演示，按自己的实际需求设置。

- `hubUrl` 是你已配对的 HTTPS 服务地址，包括部署前缀。服务器必须能直接通过该地址访问现有 Hub 的 `/api/v1/devices/me`。此地址是设备身份的唯一校验来源。
- `port` 为本机监听端口，默认 4791。每个 Hub 使用单独的配置文件、数据库和服务进程。
- `topics` 必填，至少 1 个主题，最多 24 个。服务器先按内容进行确定性匹配，再排除 `excludedTitles` 指定的标题。远端不会主动读取桌面端的关注设置。
- `blockedSubjects` 可排除推荐系统与推荐算法（`recommendations`）、数据库与 SQL（`databases`），同时检查标题及摘要。旧配置省略时服务端不新增排除条件，桌面仍会执行本机设置。若只按标题排除，将 `blockedSubjectsInExcerpt` 设为 `false`。此时摘要顺带提及数据库等工具的文章仍可入选。
- `sources` 只能填写主动选择的公开 HTTPS 来源。每个来源的 `adapter`、`category`、`target` 必须和电脑上启用的来源一致。可用适配器包括 `rss`、`arxiv`、`web_index`、`hf_daily_papers`、`hf_trending`、`github_releases`。归档会议和企业目录需使用朝夕已经适配的目标地址。
- `intervalMinutes` 为 15 到 10080 分钟。`maxItems` 为单次获取上限，范围 1 到 50。
- 配置中不要填写令牌、模型密钥、用户密码、签名 URL 或登录 Cookie。服务会在配置文件旁创建同名加 `.sqlite` 的队列库。请为该目录预留空间并限制访问。

先检查配置。在首次确认来源可用后启动服务，保持此进程随 VPS 长期运行。

```sh
cfg="$HOME/.config/zhaoxi/collector.json"
pnpm exec tsx scripts/intake-coordinator.mts "$cfg" --check
pnpm exec tsx scripts/intake-coordinator.mts "$cfg" --once
pnpm exec tsx scripts/intake-coordinator.mts "$cfg" --serve
```

`--check` 只做配置格式校验。`--once` 只采集已到期的来源，输出健康统计后退出。`--serve` 按来源间隔采集并提供认领接口。运行中不要并行启动使用同一个数据库和不同配置的实例。变更主题或来源列表时先停旧进程，重新启动会清理已撤销的候选和旧租约，保留已完成记录。

## 同域反向代理

服务只监听 `127.0.0.1`。在已有的 HTTPS 站点中单独代理这一路径，保留其他 Hub 路由不变。下面的示例适合部署前缀为 `/zhaoxi` 的 Nginx 站点。实际前缀必须与桌面配对地址一致。

```nginx
location ^~ /zhaoxi/api/v1/hub/coordination/ {
    proxy_pass http://127.0.0.1:4791/api/v1/hub/coordination/;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header Cookie "";
    proxy_cache off;
    client_max_body_size 4k;
}
```

不要将整个 Hub 转发到采集进程。让代理保持 HTTPS，不记录请求头和载荷。扩展只接受已有 Hub 核验为 `active` 的电脑令牌，每次读取候选、领取、续期和提交都会重新验证。手机令牌、未配对状态和仅本机授权都不能认领。扩展不把设备令牌写入数据库，也不向新闻来源转送令牌。设备任务接口独立于旧的手机中继队列，不会认领手机发送给其他助手的任务。

## 在电脑上启用

1. 在「资讯」中启用相应公开来源，设置关注主题和排除规则。在「设备同步」完成一次 HTTPS 双向资讯同步。
2. 打开「VPS 采集与协同翻译」，选择这台电脑可以自动领取任务，检查每日最多领取的篇数并保存。默认每台电脑每天上限 3 篇，可改为 1 到 50 篇。失败重试也会占用领取次数，按电脑本地日期重置。
3. 只有来源一致、本机启用且命中活跃关注主题的条目才可领取。已忽略、已过滤、私有笔记及未匹配的条目不会触发自动模型调用。本机设置的自动模型调用预算仍然生效。每篇可能分多批调用模型。
4. 设备成功读取协调队列后，会跳过已移交来源的本机每日收集。手动刷新仍会按本机操作执行。若停用服务器扩展，请同时在各桌面关闭自动领取，使本机恢复每日采集。
5. 可在「收集与翻译」暂停，在「设备同步」查看服务器各来源状态、待处理量和当前任务。更换服务器、设备令牌或关闭双向资讯同步后，需要重新选择自动领取。已完成译文通过原来的 Hub 传输，是否额外上传原始文件仍受原件上传开关控制。

## 重试和接管

同一论文的多个来源共享任务。认领有效期 3 分钟，处理期间每分钟续期。过期或失效的任务不能继续提交。确认租约后，电脑还需核对云端已收到双语资料，才能完成队列记录。普通同步会暂缓上传未获确认的协同结果，避免过期设备覆盖其他设备的新译文。

上传未获确认时，本机已经保存的段落会留待后续核对。任务失败后延迟 5 分钟重试，连续失败或失联累计 5 次后需人工处理。可在服务器核对来源健康、模型、网络及授权情况，再重排受阻任务。

```sh
pnpm exec tsx scripts/intake-coordinator.mts "$cfg" --status
pnpm exec tsx scripts/intake-coordinator.mts "$cfg" --retry-failed
```

`--status` 以只读方式核对现有队列。状态检查和重试都不会应用已编辑的主题或来源列表。若配置不一致，先核对配置并重启采集服务。

正常竞争下只有当前持有者会自动翻译。若模型提供商已计费而电脑在保存结果前断电，其他设备接管后可能再次调用模型。请根据服务费用配置自动调用预算。手动翻译、手动刷新和其他独立部署不在此租约的控制范围内。
