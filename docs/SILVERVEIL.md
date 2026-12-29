# 聊天窗口怎样用上 ARGENT

[Silverveil 个人版](https://github.com/Iring-collab/Silverveil) 是一个可以直接用的本机聊天应用。它把角色、对话、记忆放在用户的电脑上，模型只负责回答。已有聊天界面的开发者可以单独参考它的记忆接法。

## 先看一次改期

从 [0.3.1 下载页](https://github.com/Iring-collab/Silverveil/releases/tag/v0.3.1) 选择名称带 `Windows-x64` 的压缩包，完整解压并双击 `Silverveil.exe`。点「试试改个约定」，把周五看展改到周日。换到新对话里查，生效的是周日，原来的周五仍然能查到。这个示例使用临时资料，无需模型。

## 顺着一条记忆读代码

以下链接固定在同一版应用。可以从第二步开始，把记忆写入和查询接到自己的界面上。

| 在界面里做的事 | 宿主负责什么 | 可读的源码 |
| --- | --- | --- |
| 点「记住这句」 | 取出用户选中的消息，保留原话与出处 | [应用源码](https://github.com/Iring-collab/Silverveil/tree/v0.3.1/silverveil/src/personal) |
| 把周五更正为周日 | 追加关联旧记录的事件，再生成当前视图。旧事件保留 | [ATLAS 适配层](https://github.com/Iring-collab/Silverveil/blob/v0.3.1/silverveil/src/personal/atlas.py) · [事件写入](../memory_sync/write_event.py) · [合并](../memory_sync/merge.py) |
| 新开对话查「看展」 | 在当前资料中检索，再按记录编号回查原话 | [检索](../memory_sync/recall_v2.py) |
| 点「发前核对」再发送 | 让用户决定哪些记忆跟随这次请求，并在回复后显示实际发送的原话 | [交互代码](https://github.com/Iring-collab/Silverveil/blob/v0.3.1/silverveil/src/personal/ui/app.js) |

能查到、发给模型、模型答对是三个不同的结果。调试时先查当前有效记录，再看实际发送的原话，最后比对模型回答。换模型也能沿用原资料。

## 用了哪些部分

应用内置 [锁定清单](https://github.com/Iring-collab/Silverveil/blob/v0.3.1/argent.lock.json) 里的 ARGENT 0.6.0 文件，主要是 ATLAS 的事件写入、合并、检索和 SILVERLINE 的请求统计代码。构建时逐个核对摘要，不需要再克隆框架。个人版只在本机管理资料，未启用多端同步或后台代理。

要自己接入，先看[宿主接入](HOST_INTEGRATION.md)和[记忆体系](MEMORY_SYSTEM.md)。需要在两台设备之间传递更正时，可用[双端演练](../examples/run-two-hosts.sh)在临时目录中复现。
