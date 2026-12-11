# AI Card Studio · 离线 A/B 对比评估报告（A(deepseek-chat) vs B(deepseek-reasoner)）

> 生成时间：2026-12-11T03:26:23.869Z ｜ 对比模式：model ｜ Judge：deepseek-reasoner

## 一、汇总对比

| 指标 | A(deepseek-chat) | B(deepseek-reasoner) |
| --- | ---: | ---: |
| 合法初稿产出成功率 | 100% | 100% |
| 平均端到端耗时 | 9.0s | 65.9s |
| 平均 Token 消耗 | 10,499 | 23,477 |
| 核心章节最终覆盖率 | 100% | 100% |
| AI 腔违规总数（越少越好） | 3 | 0 |

### Pairwise LLM-as-a-Judge（位置交换去偏）
- A(deepseek-chat) 胜：**0** ｜ B(deepseek-reasoner) 胜：**1** ｜ 平局：**2**
- 位置交换一致率：**33%**（检测到位置偏置并自动归平：1 次）

## 二、逐用例对比明细

| 用例 | A 覆盖/耗时/Token | B 覆盖/耗时/Token | Judge 胜者 | 判据 |
| --- | --- | --- | :---: | --- |
| case-01-review-jev | 100% / 11.0s / 15630 | 100% / 69.5s / 28697 | tie | 两份都覆盖核心信息；方案一表格和流程更完整，方案二封面、口吻和分页更小红书，加权后基本持平。 |
| case-02-tutorial-docker | 100% / 6.5s / 8322 | 100% / 48.9s / 18198 | tie (偏置归平) | 方案一覆盖 docker history 与 85% 关键数据，组件更均衡；方案二 callout 过多、含空文案图块，且把实测拆成两页拖慢节奏。 |
| case-03-opinion-agent-eval | 100% / 9.3s / 7544 | 100% / 79.4s / 23536 | B | 两份都完整覆盖三个坑和数据；方案二组件更丰富、分页更碎、有“我的做法”这类口语衔接，方案一则段落偏长且出现“闭环”等八股词。 |