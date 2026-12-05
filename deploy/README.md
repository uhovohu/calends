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

本仓库在上游之外加的功能，逻辑放在 `app/src/fork/`，文案放在各语言的 `fork.json`；上游文件里只留调用和开关判断。设置页「自定义功能」里逐项开关（存在本机浏览器，默认开），关掉就是上游原版：

- 钱包按真实扣款显示：钱包卡片和总览钱包不按月平均，余额账户写下一笔扣款、哪天前要充多少；没记余额的写从今天到月底要扣多少（今天的也算；月底最后 3 天截到下个月月底）
- 报表顶部的真实净支出：三张卡（付出去 − 收回来）和分割线

合并上游时，冲突只会出现在 `Wallet.tsx`、`Overview.tsx`、`Report.tsx`、`Settings.tsx` 里调用 `fork/` 的那几处。
