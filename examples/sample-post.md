---
title: "跨平台图文工作流实践指南"
bili_title: "跨平台图文发布工程化实践：单源稿件与自动化预检"
xhs_title: "单源稿件高效发布小技巧"
tags:
  - 效率工具
  - 工作流
  - 自动化
bili_tags:
  - 技术分享
  - Playwright
xhs_tags:
  - 效率提升
  - 内容创作
images:
  - ./sample-cover.png
bili_image_position: bottom
platforms:
  - bilibili
  - xiaohongshu
---

## 为什么需要单源发布

写完一篇图文内容后，如果在多个平台之间反复复制粘贴、调整标题长度并手动选择配图，既耗时又容易出错。

> 保持内容来源唯一，把重复的格式校验和上传动作交给自动化脚本。

## 核心工作流

1. 使用 **Markdown + YAML Frontmatter** 维护标题、标签、配图与正文。
2. 在打开浏览器之前先完成 `pre-flight` 预检，提前拦截标题超限与缺失配图。
3. 默认采用预填模式，在确认页面状态无误后再决定是否正式发布，更多细节可参考 [项目示例](https://example.com)。
