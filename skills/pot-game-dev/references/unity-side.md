# Runner 获取、运行与性能排查

## 获取与启动预编译 Runner（推荐 `pot-dev run`）

无需 clone pot 仓库，也无需手动下载解压。直接运行 `pot-dev run <游戏目录>` 即可由 `pot-dev` 自动按当前锁定版本从 `https://github.com/chexiongsheng/pot/releases/tag/v<版本>` 下载对应平台预编译包，缓存到用户公共目录 `~/.pot/runners/<版本>/`（可用环境变量 `POT_RUNNER_CACHE` 覆盖，所有游戏共享，首次下载后直接复用）：

- `pot-dev run [游戏目录|.potg|URL]`：自动拉起/复用后台 Dev Server 并启动 Runner，等待连接就绪后立即返回（`--reset` 清空存档，`--no-dev` 纯试玩不启 Dev Server，`--js-debug 9229` 开启 V8 inspector，`--wait` 前台等待退出，`--runner-url` / `--runner-path` 指定离线包或自编译 Runner）
- `pot-dev run install [--force]`：仅预下载缓存不启动窗口
- `pot-dev run status` / `pot-dev run path`：查看缓存目录、可执行文件路径与运行状态
- `pot-dev run stop`：关闭由 `pot-dev run` 启动的 Runner 进程

如需手动下载（如离线环境或自建脚本），各平台 Release 产物如下：
- **Windows（x64）**：`PotRunner-<版本>-win64.zip` → 主程序 `PotRunner.exe`
- **macOS（Universal）**：`PotRunner-<版本>-macos.zip` → `PotRunner.app`（可执行文件位于 `PotRunner.app/Contents/MacOS/PotRunner`；首次运行若被系统拦截，先执行 `xattr -dr com.apple.quarantine PotRunner.app`）

## 运行、打开游戏与手机联调

- **一键运行（含 Dev Server）**：`pot-dev run <游戏目录|.potg|URL> [--reset]`；纯试玩不启 Dev Server 可加 `--no-dev`。
- **直接调用 Runner 可执行文件**：`PotRunner.exe <游戏目录|.potg|URL>`（macOS 为 `PotRunner.app/Contents/MacOS/PotRunner <同上>`）或 `-potOpen=<同上>`；无参数启动时显示首页（输入框 + 最近打开列表）。
- **通过已有 Dev Server 切换游戏**：`pot-dev open <游戏目录|.potg|URL> [--reset]`（或再次执行 `pot-dev run <新目录>` 也会自动复用当前在线 Runner）。
- **支持的游戏来源**：
  - 本地目录：直接读源码并监听文件变化热重载；
  - `.potg` 文件：解压到 `persistentDataPath/pot/installed/`，文件变化时重装；
  - `http://…/files/<目录>/`：镜像到 `persistentDataPath/pot/mirror/` 并每秒轮询同步（供手机 Runner 联调）。
- **存档位置**：`persistentDataPath/pot/saves/<id>.json`。
- **Dev Server 地址优先级**：命令行 `-potServer=ws://ip:port/runner`（仅本次）> Runner 面板中保存的地址（按 F1 或三指触摸打开面板）> 默认 `ws://127.0.0.1:7788/runner`。在面板中输入纯 IP（如 `192.168.1.5`）会自动补全端口与路径。
- **手机联调**：启动 `pot-dev dev --root <包含游戏目录的根路径>`，放行电脑防火墙 7788 端口；在手机 Runner 面板填入电脑 IP 后，`pot-dev open <游戏目录>` 即可同步热重载。
- **注意**：截图需要图形设备，不要给 Runner 传 `-nographics`。

## 渲染管线说明（供编写自定义 view / 着色器参考）

- Runner 使用 URP + Linear + HDR 色彩空间；所有传入 API 的颜色按 sRGB 处理，由运行时转线性。
- 天空、雾、湿润与积水、平面反射、画质由宿主渲染管线处理；雨丝、粒子迸发、调色与 bloom 等内置后处理由运行时基于 `ctx.gfx`（GLSL）实现，确保桌面与 Web 表现一致。
- 天空环境反射探针在天空参数变更时自动刷新；不要在游戏里假设存在 Unity 专属着色器。

## 性能排查

先量再改，改完在同一状态下复测。CLI 与 MCP 同名：`pot-dev perf` / `pot_perf`、`pot-dev profile` / `pot_profile`。

1. **固定测量状态**：同一场景、同一位置和朝向（可用 `pot-dev eval` 设位置/朝向后暂停游戏），保持 Runner 窗口激活（窗口失焦时 Runner 会被限速，数据不可比）。暂停只停游戏时钟，宿主帧照常跑，两个命令都按宿主帧统计。
2. **先跑概况**：`pot-dev perf 3` 输出帧率、帧间隔、JS tick（含 UI 提交单列）、tick 之外的时间（均值、p50、p95、最大值），并附宿主快照（分辨率、画质、帧率上限、vSync、GPU 与图形 API、窗口焦点、gfx 帧统计、inspector 端口）和判读提示。
3. **按提示分流**：
   - 帧率已顶到上限（targetFrameRate 60 或 vSync）：fps 不能反映优化，直接比较 `tickMs`。
   - JS tick 占帧时间一半以上：用 `pot-dev profile` 找 JS 热点。
   - JS 占比低：开销在渲染或绘制调用，优先查看 gfx 行的 draw 次数，减少分散小网格，合并网格或改用实例化绘制（`entity.instances`）。
4. **采集 JS CPU Profile**：`pot-dev profile 3 [--focus <函数名或源文件>] [--top 25] [--out profile.cpuprofile]`：
   - 启动 Runner 时用 `pot-dev run <游戏目录> --js-debug 9229`（或手动传 `-potJsDebug=9229` / 环境变量 `POT_JS_DEBUG=9229`），端口只在启动时生效。
   - `pot-dev status` 返回的 `runner.jsDebugPort` 与 `runner.address` 为默认连接目标，连不上时用 `--inspect <端口>`、`--host <IP>` 指定。同一时间只能有一个调试器连 inspector，先关掉 Chrome DevTools。
   - `(program)` 是 JS 之外的宿主/渲染/等待时间，不算 JS 热点；`ms/帧` 按同期 `perf` 帧数折算。
   - “自身耗时”找最贵的叶子函数；“包含耗时”看最贵的调用路径；“库内耗时”把底层框架/胶水耗时归并到最近的游戏调用方；`--focus` 输出匹配函数的直接调用方和三层调用链。
   - 生成的 `.cpuprofile` 可直接拖进 Chrome DevTools 的 Performance 面板查看火焰图。
5. **复测**：修改游戏代码后等待自动热重载，回到同一状态再跑 `pot-dev perf 3` / `pot-dev profile 3` 对比 `tickMs` 和目标函数的 `ms/帧`。
