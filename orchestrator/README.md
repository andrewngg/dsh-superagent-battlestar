# Object Directory + 多平台 Repo 注册表 v1 (Orch P0)

SQLite 对象目录：GitHub / GitLab / Gitee 三家 READ-only 全量扫描 + 稳定短 ID 解析。仅标准库。

## 模型
- `objects(id, kind, platform, native_id, name, url, payload, first_seen, last_seen)`，
  唯一键 `(platform, kind, native_id)`；`id` 为短 ID：repo 取仓库名小写（`stablyai/fsi` → `repo:fsi`，三平台各一行），node 取主机名（`node:mika`）。
- `scan_runs` 记录每次扫描的 inserted/updated/耗时。

## 用法
    python orch.py scan --fixture                      # 离线验收数据（无需 token）
    python orch.py scan --platforms github,gitlab,gitee --owner <org>   # 在线 READ 扫描
    python orch.py resolve repo:fsi
    python orch.py resolve node:mika
    python -m unittest discover -s tests -v

在线扫描在环境变量读 token：`GITHUB_TOKEN` / `GITLAB_TOKEN` / `GITEE_TOKEN`（只读权限即可），分页拉取、不写远端。Gitee 须给 `--owner`。

## 验收（P0）
- `SELECT count(*) FROM objects WHERE id='repo:fsi'` → 3
- `node:mika` 唯一定位 1 台设备
- 50 repo 全量扫描 <60s 且幂等（二次扫描 inserted=0）
