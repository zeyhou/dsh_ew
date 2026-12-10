# AX7103 波形验收证据

从操作者指定的构建和采集目录取证。将文件路径和实读值写入验收摘要，使用本次采集的记录建立板卡、构建和波形之间的对应关系。

| 证据 | 要核对的内容 |
| --- | --- |
| 在线升级构建和部署日志 | 记录 `UPG_BUILD_SUMMARY` 的目标槽位和构建 ID、产物 BIN 的 SHA-256、JTAG 或以太网部署确认，以及只读身份查询实读的 `image_slot` 和 `build_id`。用采集记录核对实际采集时的运行身份。 |
| Golden 顶层 `result.json` | `status` 为 `PASSED`，`hardware_status` 为 `GOLDEN_IDENTITY_VERIFIED` 时有完整首装身份结论。阶段信息可定位 `checks.ax7103_release` 和 `checks.golden_install`。 |
| `release/ax7103-release.json` 和 `release/release.json` | 前者记录槽号、构建 ID、板卡 IP 及后者的校验和 `release.sha256`。从后者的 `mcs.sha256` 取发布时的 MCS 校验和。 |
| `golden-install/result.json` 或已保存的只读状态报告 | 核对 `checks.jtag` 中的 JTAG 目标、器件和 MCS 哈希，及 `checks.golden_identity` 中实读的 `slot` 和 `build_id`。顶层报告也可能在 `checks.golden_install.checks` 下嵌套这些字段。 |
| 采集记录 | 标注实板或仿真、采集时间、板卡标识、采集时实际读取的槽号和构建 ID、仪器设置、文件路径及已有文件指纹。 |
| 波形与回归报告 | `results.json` 提供采集哈希和分析方法。比较结果或 `batch.json` 提供基线、差值和阈值判定。 |

部署状态未知时，保留现有作业凭据和日志。可用 `fpga-online-upgrade` 查询当前运行身份，将结果与原始构建、发布清单和采集记录一起归档。

| 最终状态 | 判定依据 |
| --- | --- |
| 通过 | 部署身份与发布记录一致，能够把本次实板采集关联到该构建，所有必验波形指标均通过。 |
| 失败 | 至少有一项可确认的身份、输入完整性或波形指标不符合要求。 |
| 数据不足 | 缺少证据、阈值或可比的指标，且已有证据中没有确定的失败项。 |

建议摘要记录板卡标识、实读构建 ID、槽号、采集 SHA-256、基线 SHA-256、分析区间、阈值来源和波形指标判定。把仿真复核结果单独标注为仿真。
