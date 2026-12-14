# 速卖通采集器项目协作

跨项目 Git/提交红线、`contract-tools`、速卖通上游协议分级同步与文档维护约定遵循顶层 [AGENTS.md](../../AGENTS.md)。

- **上游与下游文档分工**：速卖通上游协议（重点见“商品详情与评价采集接口”）按顶层分级同步规则维护在 [Flask 速卖通接口文档](../../Flask/docs/业务模块/速卖通接口/README.md)；本仓下游 HTTP API 文档位于 `docs/接口参考.md` 与 `docs/控制器接口协议.md`（入口见 [docs/README.md](docs/README.md)），两者不可互相替代。浏览器自动生成且代码未固定的参数标注待抓包，不用页面 Query 冒充 API schema。
- **跨项目契约**：消费 Flask CSP 查询类型（`src/generated/flask.d.ts`），并通过 `contracts/openapi.json` 向控制器提供采集/状态协议（日常可执行 `npm --prefix contract-tools run generate -- --only crawler` 与 `npm --prefix contract-tools run typecheck`）；上游动态商品字段保留开放结构。
