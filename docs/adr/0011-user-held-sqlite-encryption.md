# 0011 · 整库加密使用用户自持密钥

**Status:** provisional（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-SEC-005`、`V-OPEN-006`

## Context

Lens 的事件库会保存 Effective Context、Call、Result 和其他敏感历史。系统密钥存储能简化本机解锁，却会把数据库绑定到操作系统账户，削弱跨机器迁移；只加密部分字段又容易遗漏索引、WAL 或临时数据。

## Decision

当前只接受一组 provisional 目标约束：未来加密应由 Owner 选择，优先保持数据库迁移能力，不依赖 Lens 持久保存密钥；候选输入包括口令和外部 key 文件，解锁材料不应进入 control API、事件、日志或 Effective Context。具体 SQLite 加密实现、KDF、启动通道、运行时内存保护和轮换设计全部推迟。首版只预留 `StorageEncryptionProvider` boundary，唯一实现为 `unencrypted`；请求启用加密返回 `not_implemented`。

## Consequences

当前不会给用户造成“已经加密”的虚假保证，也避免过早绑定 SQLCipher、KDF、系统安全内存或特定 runtime 原生依赖；代价是首版敏感数据只能存入明文 SQLite。后续实现必须先解决 OPEN-DECISIONS，并由人逐行审查。

## Revisit triggers

首个整库加密 vertical slice 无法同时满足 Node、Bun 与三平台兼容，或用户明确要求系统密钥存储集成时重访；不得静默把用户自持密钥复制到项目配置。
