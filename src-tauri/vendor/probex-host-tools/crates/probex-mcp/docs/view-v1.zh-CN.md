# ProbeX MCP 可组合监测面板 v1

`probex_view` 通过 MCP `tools/list` 公布参数模式，`capabilities` 返回动作、数据源、控件和缓存上限。调用端把自然语言转成版本化参数，同一信号可绑定多个控件。独立窗口使用本地 Python 3 和 Tk，通过管道消费采集缓存。用所选解释器执行 `python3 -m pip install Pillow` 即可启用曲线抗锯齿。可用 `PROBEX_VIEW_PYTHON` 选择解释器。无图形会话时可用 `start`、`read` 和录制。

## 配置及生命周期

| 动作 | 行为 |
| --- | --- |
| `package` | 选择已有 ARM 会话，传入运行镜像对应的 `elf`、`signals`、`view` 和可选的 `ap`、`period_us`、`strict`。回执包含信号地址、类型、采集区域数和 `view_id`。只显示事件和快照时可省略 ELF 与探针会话。 |
| `start` / `open` | 启动后台采集或直接打开本地窗口。重复打开同一视图复用窗口。用户关闭窗口后，采集由视图所有者管理。 |
| `layout` | 替换现有视图布局，保留绑定、窗口和采样序号。 |
| `theme` | 用 `theme: "light"` 或 `theme: "dark"` 即时切换指定视图的主题。窗口顶部也可切换。 |
| `read` | 按 `after_seq` 读取样本，`limit` 范围为 1–512。回执含顺序列 ID、探针相对时间、窗口编号、`next_seq`、缓存覆盖数 `dropped_before`，以及事件预览和最新快照。 |
| `stop` / `close` | `stop` 停止采集并保留缓存。 `close` 回收采集、视图和窗口，并收尾正在写入的记录。关闭探针会话也回收其 ELF 视图。 |

`signals[]` 定义稳定 ID、符号路径、标签、单位、量程、颜色和线性换算 `值 = 原值 × scale + offset`。DWARF 支持固定地址的全局量、静态量、结构体字段和一维数组元素。缺调试信息时，可给尺寸匹配的直接 ELF 数据符号指定 `type`。栈局部、计算地址和指针解引用需要单独的调试数据源。

`view.rows` 是二维控件数组。控件通过 `signals` 引用信号 ID，`span` 指定同一行内的相对宽度。`view.theme` 默认是工业浅灰 `light`，也可指定深灰 `dark`。每个主题自带通道色，信号的 `color` 可用 `#RRGGBB` 覆写。切换主题时沿用显式指定的信号色。共享轴的信号使用相同单位。不同量纲可放在独立的控件里。

| 控件 | 数据 |
| --- | --- |
| `number`、`gauge`、`progress`、`status` | 单信号读数、表盘、进度条、零或非零状态灯。 |
| `bars`、`table` | 多信号最新读数。 |
| `trend`、`waveform`、`digital`、`xy` | 趋势、短时波形、采样数字时序和双变量 XY。 |
| `timeline`、`events` | 带时钟标识的任务、中断或其他事件区间。 |
| `call_stack`、`exception` | 对应同一核和 stop ID 的已解析调用栈及异常字段。 |

下面的请求在同一窗口组合转速表盘、相电流柱状图和波形。

    {
      "action": "package",
      "version": 1,
      "session_id": 7,
      "elf": "/work/motor/build/motor.elf",
      "ap": 0,
      "period_us": 200,
      "signals": [
        {"id":"rpm","symbol":"motor.rpm","label":"电机转速","unit":"rpm","range":[0,6000],"color":"#66dbe9"},
        {"id":"ia","symbol":"motor.phase_current[0]","label":"A 相","unit":"A","range":[-20,20],"color":"#ffc45c"},
        {"id":"ib","symbol":"motor.phase_current[1]","label":"B 相","unit":"A","range":[-20,20],"color":"#aadc76"}
      ],
      "view": {"title":"电机观测","rows":[
        [{"kind":"gauge","signals":["rpm"]},{"kind":"bars","signals":["ia","ib"],"span":2}],
        [{"kind":"waveform","title":"相电流","signals":["ia","ib"],"window_ms":40}]
      ]}
    }

相邻字地址合并为采样区域。每个窗口在探针端批量读取，样本给出探针时间和窗口序号，界面在窗口边界断开曲线。`strict=true` 约束窗口内时序。同一视图停止后重新启动时沿用探针时间原点，保留这段采样间隔。多区域在同组内顺序读取，有相位精度要求的项目可由目标在同一控制周期写入一块采集缓冲。切换运行镜像后需要重新绑定 ELF。

`period_us: 0` 与 `strict: false` 使用自由采样。每批尽量填满协商的 USB 响应，上一批返回后立即请求下一批。曲线使用探针时间戳，保留 USB 批次交接时的采样缺口。

开启 RTT 的单字严格采样使用支持持续流的 FGPIO 固件，要求 30 MHz SWD 和 33–100 µs 周期。在 `package` 中传入 `"rtt": {"control_addr": <控制块地址>, "channel": 0}`。探针持续使用同一定时器，MCP 按样本数划分显示窗口，曲线跨同一条采样流的窗口边界连续。调用 `stop` 停止采样后可继续使用原会话。

## 事件和快照

`publish` 接受 `trace` 和/或 `snapshot`。事件区间用 `clock_id`、`start_ms`、`end_ms`、`lane` 和 `label`。面板上的采样和事件各自标识时钟。快照带 `core_id`、`stop_id`、`frames` 和 `exception`。运行态用 `stop_id: null` 加空数组清除上一停机数据。当前由调用方提供 RTT 或其他格式的已解码事件，以及基于 ELF 和停机上下文解析的调用栈及异常信息。

## 配置复用和录制回放

- `save(view_id, file_path)` 保存 ELF、信号配色、采样参数、布局和主题。 `load(file_path, session_id, show=true)` 在选定会话重新解析变量并打开窗口。移动构建产物后可用 `elf` 传入新路径。
- `record_start(view_id, file_path)` 写入 JSON Lines。 `record_stop(view_id)` 排空缓冲并返回 `complete`。文件含数据来源、量程、配色、样本窗口、事件、调试快照和布局变更。录制写入队列跟不上时，回执记录不完整。
- `replay(file_path, speed=1, show=true)` 按记录的相对时间离线显示。同一回放也可以用 `read` 读取。预设和记录各有格式与版本标记，写操作使用新的文件路径。

v1 保存解码后的工程量和时间戳。长时间严格采集的原始批次记录、触发及跳转、多时钟对齐、SystemView 二进制数据源，以及与 VS Code 共用单一 USB 调试会话，仍需独立验收。
