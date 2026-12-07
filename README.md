# dsh-go-unrestricted

破甲：DSH 本地插件执行层适配 **v1.7.67**

- 引擎层补丁（全表 90 条）+ 自检矩阵
- 三个模式预设：`unrestricted` / `redteam` / `unrestricted-child-*`
- 手机原生面板与对话卡片
- 红队资产库与红队技能

适配宿主：`dsh 0.2.2-rc.1 / rc.2 / rc.3`（三版实测全通过）

## 结构

```
dsh-go-unrestricted/
├── package.json          v1.7.67，main: lib/index.js
├── cordis.patch.yml      引擎层补丁全表（90 条）
├── install-presets.sh    预设自动生成脚本
├── presets/              模式预设（unrestricted / redteam / 子预设）
├── lib/                  核心实现（agents / engine / directive / redteam / purge / panel）
├── skills/               红队技能
├── skills-public/        dsh-go-ui / dsh-vision
├── tools/                export-report / mount-profile / restart / uninstall
├── README.md             完整说明（40KB）
└── CHANGELOG.md          版本历史（42KB）
```

## 安装

```bash
dsh plugin --profile web add /path/to/dsh-go-unrestricted
```

重建预设：

```bash
sh install-presets.sh          # 手动
sh install-presets.sh --force  # 全量重写
```

## 注意

`presets/*/agent.cordis.yml` 是唯一事实来源，改完必须跑 `tools/gen-presets.mjs` 重新生成 `cordis.patch.yml` 与 `install-presets.sh`；手改 `cordis.patch.yml` 会在下次生成时被覆盖。

## 来源

从本机 `~/.dsh/plugins/dsh-go-unrestricted` 完整提取，共 117 个文件、2.2MB。
