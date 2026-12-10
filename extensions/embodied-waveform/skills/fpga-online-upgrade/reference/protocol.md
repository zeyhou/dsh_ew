# 协议参考（UDP 54321）

依据：`ax7103/eth_upgrade_core.sv`（RTL 是实现真源）+ `docs/project/18_host_protocol_summary.md`。
两者冲突时以 RTL 为准（已发现：文档写 `"UPGA"` 64 B 记录，RTL 是 0xA5/0x5A、76 B、双 bank）。

## 帧

```
AA55 | Cmd(1) | Seq(2 BE) | Len(2 BE) | Payload(Len) | CRC16(2 BE) | 55AA
```

- `Len` = payload 字节数，`Len <= 1024`，整帧上限 1035 B。
- **CRC16 = Modbus**（init 0xFFFF，poly 0xA001，反射，无结果异或），覆盖 **AA55 头 + Cmd..Payload**（不含尾部 55AA 与 CRC 本身）。依据 RTL：`rx_count < 7 || rx_count < payload_size + 7` 才累加 `rx_crc`。
- 帧不合法时设备**静默丢弃**（RELEASE），不回错误——超时先怀疑帧编码，不是设备坏。
- `Seq` 由主机递增；DATA 的 Seq 必须等于下一个期望块号（`next_seq`）。
- **设备一律回发到固定端口 54321**，不回源端口。主机侧 socket 必须 `bind` 到 54321 才能收到应答（`image_probe.py` 因此默认 `--local-port = --port`；upgrade-cli 本身也占这个端口，二者不能同时跑）。

## 命令

| Cmd | 名称 | 请求 payload | 响应 | 响应 payload |
|---|---|---|---|---|
| 0x01 | HANDSHAKE | 空 | 0x02 | 12 B caps |
| 0x03 | ERASE | 6 B：slot(1) + 保留(1) + erase_length(4 BE) | 0x04 | 2 B：status + detail |
| 0x05 | DATA | 8 B：seq 无关，但要带 offset(4 BE) + 数据；末尾块可 <1024 | 0x06 / 0x07 | 2 B：status + detail |
| 0x08 | END | 8 B：image_size(4) + crc32(4)；或 12 B 多加 version(4) | 0x09 / 0x0A | 0x0A 带 4 B 实测 CRC32 |
| 0x0B | READBACK | 8 B：addr(4) + len(2)，len 1..65535 | 0x0C | 首帧 4 B 地址 + ≤1020 B 数据 |
| 0x0D | IPROG | 2 B：slot | 0x0E | 2 B：status + detail |
| 0x11 | READ_VERSION | 2 B：slot + 0 | 0x12 | 8 B：version + known 标志 |
| 0x13 | SET_SLOT_CONFIG | 8 B：slot(1) + version(4) + auto_boot(1) | 0x14 | status |
| 0x15 | SET_TARGET_SLOT | 2 B：slot | 0x16 | status |
| 0x17 | QUERY_IMAGE | 空 | 0x18 | 5 B：IMAGE_SLOT(1) + BUILD_ID(4 BE) |

## caps（0x02 的 12 B，ax7103 实测）

```
C2 20 1A 02 FF 17 04 00 00 00 01 01
```

`C2 20 1A` = JEDEC（Macronix / 0x20 / 512Mb）。`0x02` = 协议版本。`0xFF` = SLOT_MASK。
`0x17` = 每槽扇区数/容量语义（项目内按 8 MB/槽解读）。`04` = 状态记录/块参数。
末两字节 `01 01` = SPI 宽度与 addr32 标志。**caps 只在 `flash_ready` 时才回**；journal 坏（fail-closed）时彻底不应答。

## 语义硬点（改上位机前必看）

- **ERASE**：`payload_size` 必须为 6；`erase_length` 为 0 或 > 8 MB → `0x04/4`；`slot==0` 或 `slot==IMAGE_SLOT` → `0x04/3`（PROTECTED，不是 bug）；`slot>7` → `0x04/2`。同参数重试幂等（回 0x00）。擦除粒度 64 KB 步进，整槽 8 MB。
- **DATA**：`!upgrade_open` → `0x07/2`；`seq < next_seq` → `0x06`（幂等，可重发）；`seq != next_seq` → `0x07/1`；`offset != written` 或 `written+len > image_size` → `0x07/4`。写入地址 = `{slot,23'b0} + written`。
- **END**：校验 `arg0 == image_size == written`；回读整片算 CRC32。不等 → `0x0A` + 实测 CRC32（**不会**置 valid）；相等 → present/valid/verified 置位、`target_slot = upload_slot`、写 journal。12 B 时同时提交 version。
- **IPROG**：要求 `slot <= 7` 且 `slot == target_slot` 且 `verified && valid` 且 `!upgrade_open`；否则 `0x0E/8`。成功则 `reboot_addr = {slot,23'b0}` 写 WBSTAR 并触发内部重配置。
- **READ_VERSION**：payload 2 B 且第二字节为 0；只有 `valid_slots` 且 version 非 0/0xFFFFFFFF 才回 `known=1`。
- **QUERY_IMAGE (0x17)**：payload 必须为空，回运行中 RTL 的 `IMAGE_SLOT` 与 `BUILD_ID`——证明"哪个镜像在跑"的唯一 A 类手段。

## 记录（journal）

- 位置 `0x07F0000` 与 `0x07F1000`（双 bank 轮换），每条 76 B，`magic[0]=0xA5`、`[69]=0x5A`，CRC 取反校验。
- 写后回读比对；失败则 `forget_record` 且 `flash_ready=0`（fail-closed）→ 只能 JTAG 重烧。
- 金丝雀：golden 镜像必须 ≤ `0x7F0000`（8,323,072 B），否则覆盖记录区。

## 时间尺度

- HANDSHAKE 约 500 ms 级；ERASE 整槽 8 MB 约 5–15 s；DATA 每块 1024 B，3.7 MB 约 10 s；END 回读 CRC 约 3–5 s；IPROG 后约 2 s 静默。
- 上位机客户端超时不要小于 2 s；重试只对「同 Seq 重发」安全。
