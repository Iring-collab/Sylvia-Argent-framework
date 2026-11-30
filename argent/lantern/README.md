# LANTERN · 检索

包含 SQLite 词面检索、可选语义候选、排序融合、召回覆盖率门控、修订核验与评估。独立演示入口为 `adapters/standalone/recall-service.mjs`；`owner-service.mjs` 是已有索引的独立所有者参考入口，需操作者提供本地配置并确认旧所有者退出。

可参考 `owner-config.example.json` 编写自己的配置；其中路径均为占位符，不能直接用于运行。实际数据与向量服务由部署者提供。索引命中不等于披露授权。
