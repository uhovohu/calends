# Calends 线上部署

[calends.uhovohu.com](https://calends.uhovohu.com) 部署在 meowjp。Cloudflare 代理域名，回源规则 `calends` 指向 nginx 的 HTTPS 端口 `53228`。nginx 配置为 `/etc/nginx/conf.d/calends.conf`，使用 `uhovohu.com` 的 Cloudflare 源证书，转发到 `127.0.0.1:8787`。

- 源码位于 `/opt/calends`，从 `uhovohu/calends` 克隆。用 `docker/Dockerfile` 构建本地镜像 `calends:local`。
- Compose 位于 `/opt/calends-deploy/compose.yml`。同目录的 `.env` 权限为 `600`，`SETUP_TOKEN` 用于首次设置密码。
- 持久数据在宿主机的 `/data/calends`，挂载到容器的 `/data`。

## 更新

先按下文备份。然后在本机仓库合并上游 `imetn/calends` 并推送到自己的仓库。

```bash
cd ~/git/calends &&
  git switch main &&
  git fetch upstream &&
  git merge upstream/main &&
  git push origin main
```

登录 meowjp，拉取代码、构建镜像并更新容器。

```bash
cd /opt/calends &&
  git pull --ff-only &&
  docker build -t calends:local -f docker/Dockerfile . &&
  cd /opt/calends-deploy &&
  docker compose up -d --wait &&
  curl -fsS http://127.0.0.1:8787/healthz
```

## 备份

在 meowjp 上短暂停止容器，打包整个数据目录，再启动容器。归档包含 SQLite 数据和附件，保存在登录用户的家目录。

```bash
(
  cd /opt/calends-deploy || exit 1
  umask 077
  docker compose stop calends || exit 1
  trap 'docker compose start calends' EXIT
  tar -C /data -czf "$HOME/calends-data-$(date +%Y%m%d-%H%M%S).tar.gz" calends
  backup_status=$?
  trap - EXIT
  docker compose start calends || exit 1
  exit "$backup_status"
)
```

## 自加功能

本仓库在上游之外加的功能，逻辑放在 `app/src/fork/`（及 `shared/net-spend.ts`），文案放在各语言的 `fork.json`；上游文件里只留最少的调用和开关判断。设置页「自定义功能」里逐项开关（默认全开），关掉即刻恢复上游原版：

- **钱包按真实扣款显示**（本机浏览器开关 `fork:wallet-simple`）：钱包卡片和总览钱包不按月平均，余额账户写下一笔扣款、哪天前要充多少；没记余额的写从今天到月底要扣多少（今天的也算；月底最后 3 天截到下个月月底）
- **报表顶部的真实净支出**（本机浏览器开关 `fork:report-net`）：三张卡（付出去 − 收回来）和分割线，组件与图表独立在 `app/src/fork/net-report.tsx`、`app/src/fork/net-charts.tsx`
- **订阅图标统一圆角**（本机浏览器开关 `fork:icon-radius`）：在 `<html>` 上加 `.fork-icon-radius`，由 `app/src/fork/fork.css` 统一按图标边长 22.5% 计算圆角
- **域名图标铺满显示**（本机浏览器开关 `fork:domain-icon-fill`）：域名分类上传的整块内嵌图片按普通订阅图标铺满显示，不再套注册商图标框
- **合租提醒只在前 3 天和当天**（服务端 `prefs['fork:carpool-no-7d']`，经 `PATCH /api/prefs` 读写，不改动 `PREF_KEYS` 和 MCP 接口说明）：Worker 定时提醒跳过到期前 7 天，只在前 3 天、当天及逾期后提醒；关掉后恢复上游的前 7 天提醒

合并上游时，冲突只会出现在 `Wallet.tsx`、`Overview.tsx`、`Report.tsx`、`Settings.tsx`、`marks.tsx`、`worker/notify.ts` 里调用 `fork/` 或判断开关的那几行。
