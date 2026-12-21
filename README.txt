# DSH Peer Sync · 局域双端同步

**电脑上聊到一半，换到手机接着聊。**

简体中文 · [English](README.en.md) · [下载最新版](https://github.com/yuguanghang516/dsh-peer-sync/releases/latest) · [安装](#安装) · [首次配对](#首次配对与发送)

把 Windows 上的 DeepSeek Harness 和安卓上的 DSH Go 连到同一个 Wi-Fi 或热点，就能互传选中的聊天。两部安卓手机也能配对。你决定同步哪些对话、何时发送，以及在接收端保存到哪个工作区。

| 想做什么 | 怎么做 |
| --- | --- |
| 在另一台设备继续对话 | 勾选聊天，点「同步一次」。原标题和可读取的附件会随聊天传过去。 |
| 只从一台设备发送 | 在「设备设置」里指定主设备，打开「允许本机发送」。 |
| 顺手带上文档和插件 | 文档放进工作区的 `DSH-Shared`，插件在「选择插件」里单独勾选。 |

**[v0.10.7 更新说明](https://github.com/yuguanghang516/dsh-peer-sync/blob/main/docs/releases/v0.10.7.md)** · 适配 DSH 0.3，修复安卓部分设置入口失效的问题，调整 Windows 同步面板。

## 安装

两端都从 [GitHub Releases](https://github.com/yuguanghang516/dsh-peer-sync/releases/latest) 下载同一版本的 `dsh-peer-sync-<版本>.tgz`。请选择 Assets 下的插件安装包，跳过 Source code 源码包。

- **Windows DSH 0.3**：将安装包解压到固定目录。打开桌面端插件管理器，选择安装插件，在「包名或地址」中输入包含 `package.json` 的本地目录（通常是解压后的 `package` 文件夹）。安装后保留该目录。独立版 DSH CLI 无法管理 Electron 桌面配置。
- **Windows DSH 0.2**：首次使用先打开桌面版一次以初始化 profile，再完全退出 DSH（包括托盘），用 DSH 的 CLI 安装。已有 `dsh` 命令时，运行 `dsh plugin --profile desktop add "file:C:/路径/dsh-peer-sync-<版本>.tgz"`。桌面客户端自带的 CLI 一般在安装目录下的 `resources/runtime/cli/bin/dsh.cmd`。
- **安卓 DSH Go**：把安装包放到手机的「下载」目录。在 **DSH Go 本机引擎的终端**运行 `dsh plugin --profile web add "file:/sdcard/Download/dsh-peer-sync-<版本>.tgz"`。

命令中的 `<版本>` 换成下载文件的实际版本号。安装后重启各自的本机引擎，再在两端各打开一个 DSH 工作区。

## 首次配对与发送

1. Windows 启动 DSH 后，点左栏「局域同步」。手机打开聊天页的「局域双端同步」，或在「全部功能」里打开「同步中心」。
2. 建议在安卓的「配对新设备」里点「创建邀请」。另一端打开「配对新设备 → 查找附近设备」，点邀请方，输入显示的 20 位邀请码。查找不到时，填写邀请方显示的 IP 和端口。邀请码五分钟内有效。创建邀请的一端需要 OpenSSL。
3. 两端分别选择本机要同步的工作区。已有配对在「设备设置」显示各自绑定的路径。收到的聊天保存到该配对的本机工作区；同 ID 的聊天若已经属于另一个本机工作区，插件会报告冲突并保留原记录。
4. 回到首页点接收设备，进入「选择聊天」勾选，再点「同步一次」。两端需要保持本机引擎运行。首页会显示方向和本机所选数量。首次建议只发一条测试聊天，在接收端确认后核对标题和附件。

## 常用设置

- **传输方向**：在该配对的「设备设置」选择「双向手动同步」「本机为主」或「对端为主」。主设备开启「允许本机发送」后，每次仍由本人点「同步一次」发起。
- **删除聊天**：主设备选择一条聊天，预览后确认删除本机或指定对端。对端可独立允许删除，存在不同续写的对端记录会保留。删除的文件在对应设备暂存七天。
- **本机自动整理**：默认关闭。可在设备设置里打开。内容完全相同、符合归档条件的同步副本会进入 DSH 的归档列表。
- **文件与插件**：共享文档可放在工作区的 `DSH-Shared`（常见格式，单个 16 MiB 以内）。在同步中心选设备，打开「选择插件」逐项勾选。每对设备独立保存。接收端可单独决定是否安装对端发来的插件。返回首页点「同步一次」。

## 兼容性和更新

包声明 Node.js 20 或以上、DSH 引擎 `>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0-0`。手机需要支持插件面板的 DSH Go 和本机引擎。访客网络、路由器的设备隔离或 VPN 可能影响发现和连接。

旧版手动配置可继续保留在本机。高级用户仍可用 [pair.py](pair.py) 创建配置或查看 `peer-sync-settings.json`。配对密钥和账号凭据留在本机。检查更新时，在相应 profile 运行 `node node_modules/dsh-peer-sync/update.js`，加 `--download` 可下载经过 SHA‑256 校验的 GitHub Release 安装包。

作者 [yuguanghang516](https://github.com/yuguanghang516)。遇到问题可以在 [Issues](https://github.com/yuguanghang516/dsh-peer-sync/issues) 附上两端版本与现象。欢迎给仓库点 Star。
