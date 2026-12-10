# 七步流程与门禁

每一步都有 A 类证据才允许往下走。顺序不可交换：**先证明 golden 能启动，再升级 slot**，因为 golden 是唯一的恢复通道。

## Step 1 — 构建 golden（A 类）

```tcl
namespace eval ::upg {}
set ::upg::o(-src)  "/path/to/workspace/ax7103"
set ::upg::o(-slot) 0
set ::upg::o(-jobs) 8
source .../fpga-online-upgrade/script/actions/build.tcl
```

使用 [批处理模板](../template/run_flow.tcl) 时，填入实际工作区和内置 Skill 路径，每次选择一个 `ACTION`。Windows 上使用 wrapper 设置参数再启动 Vivado，避免 `vivado.bat` 将 `-tclargs` 参数传成字面量 `::argv`。

产物（默认 `<parent-of-src>/temp/build/upgrade/`）：
- `<top>_slot<N>.bit` / `<top>_slot<N>.bin`（`write_cfgmem -format BIN -size 4 -interface SPIx1`）
- `reports/<stem>_timing.rpt` / `_utilization.rpt` / `_drc.rpt`
- `prj_<stem>/`：每个 stem 一个工程目录

门禁（任一不通过 → `UPG_STATUS=FAIL`，不出镜像）：
- `WNS < 0` 或 `WHS < 0`（`-allow-negative 1` 才能放行，仅供实验）
- DRC error > 0
- 抓不到 setup 路径（时钟没约束）

脚本同时打印真正进了比特流的 `BITSTREAM.CONFIG.*` / `CFGBVS` / `CONFIG_VOLTAGE`，与 profile 的 `flash.expect` 对照。**这是「启动属性一致性」的 A 类证据，不要拿文档模板代替 XDC。**

本仓库踩过的两个坑：
- `[Project 1-161] Failed to remove the directory ...prj.runs`：同一个 `prj/` 被 agent 会话打开时又开批处理。用 `prj_<stem>` 隔离。
- `[Common 17-53] No Verilog or VHDL sources found in project`：`source_mgmt_mode=All`（自动层级更新）下 `launch_runs` 误判。脚本已强制 `set_property source_mgmt_mode None`。

## Step 2 — JTAG 烧 golden 到 Flash（A 类操作 / B 类效果）

```tcl
namespace eval ::upg {}
set ::upg::p(-bin)  ".../eth_upgrade_top_slot0.bin"
set ::upg::p(-part) "xc7a100tfgg484-2"
set ::upg::p(-boot) 1
source .../fpga-online-upgrade/script/actions/program.tcl
```

关键点：
- **必须先把 flash-access 设计装进 FPGA**：`program_hw_devices $dev` + `PROGRAM.UNUSED_PIN_TERMINATION=pull-none`。缺这一步 SPI 引脚无人驱动，报 `[Labtools 27-3347] Failure to set flash parameters`。这是 XAPP586 的标准顺序，**与板子是否从 SPI 启动无关**（这点曾被误判为启动模式问题）。
- `PROGRAM.ADDRESS_RANGE=use_file` + `ERASE=1`：只擦文件覆盖的那段地址，slot1..7 与状态记录区不受影响——这就是「不整片擦」的正确实现。
- `-part` 与 JTAG 链上器件比对（JTAG 只报器件级 `xc7a100t`，故按前缀匹配），不一致直接失败，防止烧错板。
- `-boot 1` 调 `boot_hw_device`，FPGA 立刻从 Flash 重配置，不用拔电。之后**只有 ETH 能证明真的启动成功**。

## Step 3 — 证明 golden 活着（A 类）

```bash
vivado -mode batch -source temp/scratch/action_info.tcl     # 或会话内 source upgrade.tcl，-action info
```

期望 `--info` 回 12 B caps（ax7103：`C2 20 1A 02 FF 17 04 00 00 00 01 01`）。失败按顺序排除：
1. `[nic]` 没有同网段地址 → PC 网卡没配（例 192.168.0.10/24）。
2. 有网段但 CLI 超时 → golden 没跑起来（回 Step 2 看 DONE），或 IP/MAC 不匹配。
3. **不要用 ping 判链路**：本项目 golden 不响应 ICMP（`ping` 报 transmit failed），但 UDP 54321 正常。ping 通不通都不是判据。

## Step 4 — 构建 slot 镜像（A 类）

```tcl
set ::upg::o(-slot) 1        ;# → IMAGE_SLOT=1, BUILD_ID=0x41583031
source .../script/actions/build.tcl
```

slot 镜像必须与 golden 用**同一条** `write_cfgmem` 参数生成（同 `-format/-size/-interface`），位序才一致；混用 `write_bitstream -bin_file` 的 `.bin` 会得到不同位序，写进去"成功"但启动失败。

## Step 5 — ETH 在线升级（A 类）

```bash
vivado -mode batch -source temp/scratch/action_upgrade.tcl   # -action upgrade -file ...bin -slot 1
```

CLI 内部走 HANDSHAKE → ERASE → DATA(1024 B/块) → END。通过需要**两条都成立**：
1. 退出码 0；
2. END 回读的 CRC32 == 本地文件 CRC32。设备只在**不等**时回 `0x0A` 并带实测 CRC32 —— 拿它和本地 CRC 比，能区分「文件传错」与「Flash 写坏」。

`--no-iprog` 只写不跳。日志在 `temp/log/upg_cli_<action>_<stamp>.log`。

## Step 6 — 证明新镜像在跑（A 类）

IPROG 后设备约 2 s 不应答，之后：

```bash
python "<skill-dir>/script/actions/image_probe.py" --ip "<board-ip>" --port 54321
```

期望 `image_slot=1 build_id=0x41583031`。**只看到 `0x0E/IPROG OK` 不够**——那只说明命令被接受。`image_probe.py` 直接读运行中 RTL 的 `IMAGE_SLOT/BUILD_ID`（协议 0x17→0x18），是唯一能证明「跳过去了且新镜像的 ETH 栈在跑」的证据。

## Step 7 — 回退

协议**不允许** IPROG 回 slot 0（`0x0D` 要求 `slot == target_slot` 且该 slot verified）。回退只有两条路：
- 重新上电：`CONFIGFALLBACK=ENABLE` + `PERSIST=NO`，新镜像启动失败会回落 golden；
- JTAG 重烧 golden（Step 2）。

因此升级前先把「断电重启能起 golden」这件事验证一遍（固件在 Flash、mode=001、DONE 由 Flash 启动而非 JTAG）。

## 失败诊断

状态码（响应第 3 字节是命令，第 4 字节是状态，第 5 字节常是细节）：

| 状态 | 含义 | 细节 → 下一步 |
|---|---|---|
| 0x01 | 帧格式错 | 查 AA55/55AA、`Len == packet-11`、CRC16（覆盖头部） |
| 0x02 | 地址越界 | slot > 7，或 offset/size 超出 64 MB |
| 0x03 | PROTECTED | slot 0 或当前运行 slot；换 slot |
| 0x04 | 长度/参数错 | 1=payload 长度，2=slot 越界，3=受保护，4=erase_length 非法 |
| 0x05 | 写失败 | 细节=flash 错误码；查 SPI 模式、WP#、供电 |
| 0x06 | BUSY | 同 Seq 重发（幂等），不要改 Seq |
| 0x07 | 时序/顺序错 | 1=Seq 跳号，2=未 ERASE，4=offset 不等于已写长度 |
| 0x08 | IPROG 失败 | slot != target_slot、未 verified、或 upgrade_open 未关 |
| 0x09 | 接收溢出 | 帧长 > 1035 或 payload > 1024 |

现象 → 探针：
- `--info` 完全无响应：先 `[nic]`，再确认 `boot_hw_device` 后 DONE 为高，最后核 LOCAL_IP/MAC。
- `--info` 通、ERASE 回 0x03：正常保护，换 slot。
- DATA 回 0x07/2：没 ERASE，或 ERASE 的 length 与镜像大小不一致（END 校验 `image_size == written`）。
- END 回 0x0A：CRC32 不一致。本地 CRC == 返回实测值 → 主机侧算错/传错文件；不等 → Flash 内容坏了（重擦重写，再查 SPI 与供电）。
- IPROG 回 0x0E/8：`target_slot` 不匹配（END 会把 target_slot 设成刚写完的 slot）或 verified 未置。
- IPROG 成功但 ETH 不再响应：新镜像时钟/引脚/PHY 配置与 golden 不同，或镜像本身不可启动；等看门狗/回退，或重新上电回落 golden。
