# Text2SQL Method Lab

一个与演示文稿第二章对应的 BIRD Dev 交互实验台。选取所有同时具备三种难度的数据库，每个数据库各抽取 1 道 Simple、1 道 Moderate、1 道 Hard（数据集中对应 `challenging`）。当前共覆盖 11 个数据库、33 道题。

原始 BIRD 文件保持不变。经人工审计修正的问题、Evidence 与标准 SQL 存放在 `bird-dev-dataset/corrections.json`，运行时自动覆盖。

## 启动

### 准备 BIRD Dev 数据集

仓库不包含约 1.4GB 的 BIRD Dev 数据。请将数据集放到以下结构：

```text
bird-dev-dataset/
├── dev.json
├── dev_tables.json
└── dev_databases/
    └── {db_id}/
        └── {db_id}.sqlite
```

`bird-dev-dataset/corrections.json` 已纳入版本管理，服务启动时会自动覆盖经人工审计的问题、Evidence 和标准 SQL。

### 安装与运行

```bash
nvm use
pnpm install
pnpm dev
```

项目固定使用 Node.js 22（见 `.nvmrc`）。`better-sqlite3` 是原生模块，安装依赖和启动服务必须使用同一 Node 主版本。如果切换过 Node，请执行：

```bash
npm rebuild better-sqlite3 --build-from-source
```

打开 http://localhost:5173，在右上角配置任意 OpenAI Chat Completions 兼容接口。可以分别配置 SQL 生成模型和更强的候选选择器模型；完整配置会缓存在当前浏览器。

## 组合式实验

页面默认只提供一个基本组 Baseline。可以新增、重命名或删除对照组，并为每组独立勾选：Schema Linking、值检索、知识注入、复杂分解、多路径、执行选择。

运行后可展开每一道题，查看实际使用的 Schema、字段画像、BIRD evidence、处理步骤、多路径候选、执行观察和最终 SQL。对照结果区会横向展示各组整体与分难度准确率。

后端以只读方式打开 SQLite；预测 SQL 与标准 SQL 的无序结果集完全等价时判为正确。
