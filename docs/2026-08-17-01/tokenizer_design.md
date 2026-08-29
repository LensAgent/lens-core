# 现代大模型 Token 长度比例（TEL）与通用 Token 估算方法调研

> 调研日期：2026-08-17
> 调研对象：DeepSeek、Claude、GPT、Kimi、GLM、Gemini，以及 Cherry Studio、OpenCode 等客户端 / Agent 项目的 token 长度预测实现。
> 目标：研究在**不知道具体模型 tokenizer、只拿到文本本身**时，如何低成本预测 token 长度，并给出适用于现代模型的通用 TEL（Token Equivalent Length）方案。

---

## 1. 问题背景

很多 LLM 应用都需要在请求真正发送给模型之前预测 token 数，例如：

- 判断是否即将超过 context window
- 提前触发 conversation compaction
- 文本 chunking
- RAG 文档切片
- UI 显示上下文占用率
- 粗略预测 API 成本
- 控制 tool result / shell output 长度
- 多模型客户端在无法加载所有 tokenizer 时做统一估算

最简单、也很常见的方法是：

```ts
tokens ≈ text.length / 4
```

也就是假设：

```text
1 token ≈ 4 characters
```

这一经验规律主要来自英文文本。

问题是，现代模型已经覆盖：

- 中文 / 日文 / 韩文
- 多语言文本
- 源代码
- JSON
- URL
- UUID
- hash
- emoji
- tool calls
- tool results

这些文本的 tokenization 特性差异极大。

因此，本次调研的核心问题是：

> 是否可以设计一个**不依赖具体 tokenizer、不依赖模型名称、只依赖输入文本本身**的通用 token 长度估算方法？

结论是：

> **可以，而且明显应该比统一的 `chars / 4` 更细。**

---

# 2. TEL 的定义

为了统一讨论，本文定义：

```text
TEL = tokens / Unicode characters
```

即：

\[
TEL = \frac{\text{Token 数量}}{\text{Unicode 字符数}}
\]

例如：

| TEL | 等价 chars/token |
|---:|---:|
| 0.20 | 5.00 chars/token |
| 0.25 | 4.00 chars/token |
| 0.30 | 3.33 chars/token |
| 0.50 | 2.00 chars/token |
| 0.60 | 1.67 chars/token |
| 0.667 | 1.50 chars/token |
| 1.00 | 1.00 char/token |
| 2.00 | 0.50 char/token |

注意：

> 字符数量最好按 **Unicode code point** 计算，而不是 JavaScript `string.length`。

因为 JavaScript 的：

```ts
text.length
```

计算的是 UTF-16 code units。

某些 emoji、扩展 Unicode 字符会占两个甚至多个 UTF-16 code units。

更可靠的方法例如：

```ts
Array.from(text).length
```

或者直接：

```ts
for (const ch of text) {
  // ch 是一个 Unicode code point
}
```

---

# 3. 调研方法

本次调研使用了三类证据。

## 3.1 厂商官方文档

优先查找：

- token 与 character / word 的官方换算
- 官方 tokenizer API
- tokenizer 更新说明
- vocab / encoding 信息

这类数据可信度最高。

---

## 3.2 官方开放 tokenizer

对于公开 tokenizer 的模型，查看：

- tokenizer vocab
- tokenizer 类型
- pre-tokenizer 规则
- BPE / tiktoken 配置
- 对典型文本做小规模测试

这类结果属于：

> 可复现的工程实测

但仍不能代表所有语料上的绝对平均值。

---

## 3.3 开源 AI 客户端 / Agent 项目源码

重点研究：

- Cherry Studio
- OpenCode
- tokenx

关注的问题不是它们最后显示多少 token，而是：

> 它们在**没有准确 tokenizer 时是如何做 preflight estimation 的**。

---

# 4. 一个重要原则：不要把 vocab 大小直接等同于 TEL

现代模型的 vocab 越来越大，例如：

- 100K+
- 128K+
- 160K+
- 200K+

一般而言，更大的 vocab 能覆盖更多：

- 高频单词
- 高频中文词组
- 多语言片段
- 代码模式

因此通常能提高 token compression。

但是：

```text
vocab size 大
```

并不能直接推出：

```text
chars/token 一定更高
```

实际 tokenization 还受到：

- BPE merge rules
- SentencePiece 配置
- pre-tokenizer
- Unicode normalization
- 数字规则
- whitespace 规则
- special tokens
- 训练语料分布

影响。

因此本文不会仅通过 vocab size 推导 TEL。

---

# 5. 各现代模型的 token 比例

## 5.1 DeepSeek

DeepSeek 官方文档给出了非常有价值的经验比例：

```text
1 English character ≈ 0.3 token
1 Chinese character ≈ 0.6 token
```

即：

| 内容 | TEL | chars/token |
|---|---:|---:|
| 英文 | ≈ 0.30 | ≈ 3.33 |
| 中文 | ≈ 0.60 | ≈ 1.67 |

这组数据是目前设计跨模型 TEL 时最有价值的官方参照之一。

DeepSeek 官方同时强调：

> 不同模型 tokenizer 会产生差异，应以真实 API usage 为准。

因此：

```text
English = 0.30
Chinese = 0.60
```

适合作为 heuristic，而不是精确 tokenizer。

官方文档：

```text
https://api-docs.deepseek.com/zh-cn/quick_start/token_usage
```

---

# 6. GLM / Z.ai

Z.ai 官方文档给出的经验值是：

```text
1 token ≈ 0.75 English words
1 token ≈ 1.5 Chinese characters
```

因此中文：

\[
TEL_{zh} = \frac{1}{1.5}
\]

即：

```text
TEL ≈ 0.667
```

也就是：

```text
1 Chinese character ≈ 0.667 token
```

或者：

```text
1 token ≈ 1.5 Chinese characters
```

因此：

| 模型 | 中文 TEL |
|---|---:|
| DeepSeek | ≈ 0.60 |
| GLM | ≈ 0.667 |

已经可以看到，现代中文优化 tokenizer 的自然中文比例通常明显低于：

```text
1 汉字 = 1 token
```

Z.ai 还提供 tokenizer API，可以根据具体模型对完整请求进行实际 tokenization。

相关文档：

```text
https://docs.z.ai/guides/overview/concept-param
https://docs.z.ai/api-reference/tools/tokenizer
```

---

# 7. OpenAI GPT 系列

OpenAI 长期提供的英文经验值是：

```text
1 token ≈ 4 English characters
```

因此：

```text
English TEL ≈ 0.25
```

即：

\[
TEL_{en} \approx \frac14=0.25
\]

需要特别注意：

> 这个经验数字主要是针对普通英文自然语言。

不能简单推出：

```text
Chinese TEL = 0.25
```

现代 OpenAI 模型 tokenizer 已经从老一代的 `cl100k_base` 逐步切换到 `o200k_base`。

OpenAI 官方 `tiktoken` 的模型映射显示，现代：

- GPT-4o
- GPT-4.1
- GPT-5 系列
- o 系列

主要使用：

```text
o200k_base
```

而旧 GPT-4 / GPT-3.5 时代主要使用：

```text
cl100k_base
```

相关资料：

```text
https://platform.openai.com/tokenizer
https://github.com/openai/tiktoken
```

### 结论

英文可以较可靠地把：

```text
TEL ≈ 0.25
```

作为经验起点。

但 OpenAI 没有发布一个适用于现代 GPT 全系列的固定：

```text
中文 characters/token
```

常数。

因此跨模型 estimator 不应该伪造一个“GPT 中文官方比例”。

---

# 8. Google Gemini

Google Gemini 官方文档同样给出了：

```text
1 token ≈ 4 characters
```

因此普通英文：

```text
TEL ≈ 0.25
```

Google 同时说明：

```text
100 tokens ≈ 60–80 English words
```

因此 Gemini 的普通英文 heuristic 与 OpenAI 的传统经验值很接近。

Google 同样提供：

```text
countTokens
```

能力。

这说明真正需要准确 token 数时，官方推荐的方法仍然是：

> 使用目标模型的 tokenizer / count API。

相关文档：

```text
https://ai.google.dev/gemini-api/docs/tokens
```

---

# 9. Claude / Anthropic

Claude 是本次调研中一个非常重要的案例。

传统 Anthropic / LLM 工程经验中，也经常使用：

```text
~4 English characters/token
```

即：

```text
TEL ≈ 0.25
```

但是 Anthropic 最新文档明确指出：

> Claude 4.7 及以后模型使用了新的 tokenizer。

对于相同文本，相比之前的 tokenizer：

```text
大约会产生 30% 更多 token
```

具体变化依赖实际内容。

这意味着：

> **即使同一个厂商内部，固定 chars/token 常数也会随着 tokenizer 代际发生明显变化。**

如果只为了建立工程 intuition，把传统：

```text
0.25 token/character
```

乘以：

```text
1.3
```

可以得到：

\[
0.25\times1.3=0.325
\]

即：

```text
~0.325 token / English character
```

或者：

```text
~3.08 English chars/token
```

但需要强调：

> 0.325 是根据 Anthropic “约 +30% token”做出的工程推导，不是 Anthropic 发布的官方固定 TEL。

Anthropic 官方建议准确计算时使用：

```text
count_tokens
```

并针对最终准备使用的目标模型计数。

相关文档：

```text
https://platform.claude.com/docs/en/build-with-claude/token-counting
```

---

# 10. Kimi

Kimi 的 tokenizer 对中文尤其值得关注。

Moonshot 开放的 Kimi K2 tokenizer：

- vocab 大约 160K
- tokenizer 基于 tiktoken 风格
- pre-tokenizer 对 Han 字符有专门规则

例如 tokenizer pattern 中存在类似：

```regex
[\p{Han}]+
```

的规则。

官方仓库：

```text
https://github.com/moonshotai/Kimi-K2
```

---

## 10.1 Kimi K2 小样本测试

使用公开 tokenizer 对一组典型文本进行小规模 plain-text 测试后，得到大致结果：

| 测试文本 | chars | tokens | TEL | chars/token |
|---|---:|---:|---:|---:|
| 中文自然文本 | 151 | 79 | 0.523 | 1.91 |
| 英文自然文本 | 454 | 77 | 0.170 | 5.90 |
| 中英 + TypeScript | 117 | 40 | 0.342 | 2.92 |
| TypeScript 代码 | 256 | 73 | 0.285 | 3.51 |
| 连续数字 | 30 | 10 | 0.333 | 3.00 |
| UUID | 36 | 18 | 0.500 | 2.00 |
| URL | 70 | 22 | 0.314 | 3.18 |
| Emoji 样本 | 14 codepoints | 28 | 2.00 | 0.50 |

重要说明：

> 这是一组**小规模测试数据**，并不是 Moonshot 发布的官方平均 TEL。

不能写成：

```text
Kimi 官方中文 TEL = 0.523
```

更准确的说法是：

```text
Kimi K2 公开 tokenizer 在本次中文自然语言小样本中 ≈ 0.52 token/char
```

---

# 11. 中文模型的整体范围

目前比较有依据的中文数据包括：

```text
Kimi K2 小样本      ≈ 0.52
DeepSeek 官方       ≈ 0.60
GLM 官方            ≈ 0.667
```

因此，对于现代、中文能力较强、vocab 较大的 tokenizer，可以粗略认为：

\[
\boxed{0.5\sim0.7\ token/汉字}
\]

是一个相当值得关注的中心范围。

因此：

```text
1 Chinese char = 1 token
```

更像一个：

> 安全保守值

而不是现代中文 tokenizer 的平均值。

如果需要选择一个模型无关的中文 expected TEL，本次调研认为：

```text
0.60 ~ 0.65
```

是比：

```text
1.0
```

更合理的中心。

推荐取：

```text
0.62
```

作为 expected 默认值。

---

# 12. 不同内容类型的差异远大于不同模型之间的差异

调研过程中另一个非常重要的结论是：

> 对通用 token estimator 来说，“文本是什么类型”往往比“模型是哪一家”更重要。

例如：

```text
普通英文文章
```

和：

```text
550e8400-e29b-41d4-a716-446655440000
```

即使字符数一样，token 数也可能差很多。

典型类别至少应该区分：

- Latin prose
- Han / CJK
- Kana
- 数字
- punctuation
- code operators
- UUID
- hash
- URL
- JSON
- emoji
- unknown Unicode
- whitespace
- newline / indentation

因此一个真正通用的 estimator 不应该只有：

```ts
text.length / N
```

而应该：

> 一次扫描文本，根据字符 / run 类型使用不同的 TEL。

---

# 13. OpenCode 的实现

研究 OpenCode 当前源码后发现，它的基础 token estimator 极其简单。

文件：

```text
packages/core/src/util/token.ts
```

核心代码：

```ts
export * as Token from "./token"

const CHARS_PER_TOKEN = 4

export const estimate = (input: string) =>
  Math.max(0, Math.round(input.length / CHARS_PER_TOKEN))
```

也就是：

\[
tokens\approx\frac{text.length}{4}
\]

GitHub：

```text
https://github.com/anomalyco/opencode/blob/dev/packages/core/src/util/token.ts
```

---

# 14. OpenCode `/4` 的优点

它的主要优点是：

- O(1) 附加内存
- 极其便宜
- 没有 tokenizer dependency
- 不需要知道 model
- 不需要知道 provider
- 英文自然语言上通常不会离谱

因此它非常适合：

```text
low-cost preflight heuristic
```

---

# 15. OpenCode `/4` 对中文的问题

假设：

```text
1 Chinese char -> 0.25 token
```

那么与官方数据相比：

### DeepSeek

```text
实际经验值 ≈ 0.60
估算值      = 0.25
```

低估倍数：

\[
0.60/0.25=2.4
\]

即：

```text
约低估 2.4 倍
```

### GLM

```text
实际经验值 ≈ 0.667
估算值      = 0.25
```

低估：

\[
0.667/0.25\approx2.67
\]

所以中文 context estimation 如果直接用：

```ts
text.length / 4
```

可能严重低估。

---

# 16. OpenCode 做对的另一件事

虽然 `/4` 很粗，但 OpenCode 在 compaction 相关逻辑中并不只是：

```ts
Token.estimate(message.text)
```

而是会对结构化对象：

```ts
Token.estimate(JSON.stringify(value))
```

也就是说先把实际上下文结构序列化成文本，再 estimate。

在：

```text
packages/core/src/session/compaction.ts
```

可以看到：

```ts
const estimate = (value: unknown) =>
  Token.estimate(JSON.stringify(value))
```

相关源码：

```text
https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/compaction.ts
```

这个设计思想非常值得保留：

> **估算函数可以很简单，但估算的输入应该尽量接近真正送入模型的 representation。**

---

# 17. Cherry Studio 的实现

Cherry Studio 当前实现比 OpenCode 更复杂，也更值得参考。

它并没有对所有模型统一：

```text
chars / 4
```

而是引入了：

```text
TokenDialect
```

概念，根据 provider / model 选择不同策略。

---

# 18. Cherry Studio 的 Anthropic count_tokens 路径

当前 API Gateway 的：

```text
POST /v1/messages/count_tokens
```

最终调用：

```ts
estimateAnthropicRequestTokens(...)
```

源码路径：

```text
src/main/features/apiGateway/routes/messages.ts
src/main/features/apiGateway/tokens/estimateAnthropicRequestTokens.ts
```

整体逻辑是：

```text
Anthropic dialect
    ↓
优先调用 provider 官方 count_tokens
    ↓
成功 -> 使用官方真实 token 数
    ↓
失败 -> 本地 estimator fallback
```

这是一种非常合理的架构。

---

# 19. Cherry Studio 不直接数原始 body

Cherry Studio 一个非常关键的设计是：

> 它尽量先把输入转换为真正准备发送给下游 provider 的 ModelMessage representation，再进行估算。

源码注释明确写到：

```text
Estimate input_tokens against the representation
the downstream provider actually receives.
```

这样可以正确处理：

- capability 被过滤掉的 image
- tool definitions
- tool results
- message conversion
- provider dialect
- media

相比直接：

```ts
estimate(JSON.stringify(rawRequest))
```

会更加准确。

---

# 20. Cherry Studio 不同 dialect 的文本 tokenizer

当前 profile 大致是：

```ts
const PROFILES = {
  anthropic: {
    text: () => tokenxTokenizer,
    ...
  },

  openai: {
    text: loadGptO200kTokenizer,
    ...
  },

  google: {
    text: () => tokenxTokenizer,
    ...
  },

  ollama: {
    text: () => tokenxTokenizer,
    ...
  }
}
```

也就是说：

| Dialect | Text Tokenizer |
|---|---|
| Anthropic | tokenx fallback |
| OpenAI | 真正的 o200k BPE |
| Google | tokenx heuristic |
| Ollama | tokenx heuristic |

Anthropic 如果能够 remote count，则优先 remote exact count。

---

# 21. Cherry Studio 的 OpenAI tokenizer

OpenAI 分支会 lazy-load：

```ts
import("gpt-tokenizer/encoding/o200k_base")
```

并调用：

```ts
countTokens(text)
```

即：

> OpenAI dialect 尽量使用真正 BPE tokenizer。

代码还专门说明：

```text
openai-compatible relays like deepseek/qwen route here too
```

但源码也明确承认：

```text
an approximation
```

原因很简单：

> OpenAI-compatible API 并不意味着 tokenizer 与 OpenAI 相同。

所以：

```text
DeepSeek API compatible with OpenAI
```

并不能推出：

```text
DeepSeek tokenizer == o200k
```

---

# 22. Cherry Studio 的 textTokenizer 抽象

Cherry Studio 定义了一个简单接口：

```ts
export interface TextTokenizer {
  readonly id: string
  count(text: string): number
}
```

然后可以插入：

```text
真实 tokenizer
```

或者：

```text
heuristic tokenizer
```

这是一个很好的抽象：

```text
consumer
   ↓
TextTokenizer
   ↓
exact / approximate
```

消费者不需要关心底层是不是准确 BPE。

---

# 23. Cherry Studio 使用 tokenx 作为 fallback

Cherry Studio 当前依赖：

```text
tokenx
```

其用途是：

> 在没有合适的精确 BPE tokenizer 时，进行模型无关的字符 heuristic。

代码：

```ts
export const tokenxTokenizer: TextTokenizer = {
  id: "tokenx",
  count: (text) =>
    text ? estimateTokenCount(text) : 0
}
```

这与本文目标高度相似。

---

# 24. tokenx 的思路

tokenx 并不是简单：

```text
chars / 4
```

而是：

> 对文本进行快速分类，然后根据类别采用不同的 chars/token 规则。

当前版本源码注明：

```text
All ratios are calibrated against OpenAI's o200k_base encoding
```

其中部分默认规则：

```ts
const DEFAULT_CHARS_PER_TOKEN = 6
```

即普通 Latin：

```text
~6 chars/token
```

但遇到 CJK 后会进入单独规则。

---

# 25. tokenx 的主要 heuristic

大致可以概括为：

| 内容类型 | heuristic |
|---|---:|
| 普通 Latin | ≈ 6 chars/token |
| Han | ≈ 1 char/token |
| Kana | ≈ 1.35 chars/token |
| 连续数字 | ≈ 3 digits/token |
| punctuation run | ≈ 2 chars/token |
| emoji | 独立特殊规则 |
| 普通 whitespace | ≈ 0 |
| 结构化 newline / indent | 额外计算 |

其中代码：

```ts
const KANA_CHARS_PER_TOKEN = 1.35
```

数字：

```ts
return Math.ceil(segment.length / 3)
```

punctuation：

```ts
return Math.ceil(segment.length / 2)
```

---

# 26. tokenx 为什么给 Han 1 token/char

tokenx 源码注释明确表达了设计意图：

```text
kanji and hanzi price at one token per character
– the safe upper bound
```

也就是说：

```text
Han = 1 token/char
```

不是为了精确模拟现代 GPT / DeepSeek / Kimi 的平均 tokenizer。

而是为了：

> context estimation 时尽可能不要低估。

这一点非常重要。

它意味着其实存在两种不同目标：

### 目标 A：预测真实 token 数

应该尽量接近：

```text
expected value
```

### 目标 B：防止 context overflow

应该倾向：

```text
safe upper estimate
```

这两个目标不应该强行共用同一个常数。

---

# 27. Cherry Studio 和 OpenCode 给我们的共同启示

两种实现看起来差异很大，但其实有一个共同架构思想：

```text
真正请求后：
相信 provider 返回的 usage
```

以及：

```text
请求之前：
只需要一个足够便宜的 preflight estimator
```

也就是说：

> 本地 estimator 不需要承担“账单级精确 tokenizer”的责任。

它更适合作为：

```text
preflight context predictor
```

---

# 28. 一个很重要的架构结论

我们可以把 token estimation 分成三个层级。

## Level 1：Provider exact count

如果 provider 有：

```text
count_tokens
tokenizer
usage
```

优先使用。

例如：

```text
Anthropic count_tokens
Gemini countTokens
GLM tokenizer API
```

---

## Level 2：本地 exact tokenizer

如果 tokenizer 可获得，例如：

```text
OpenAI o200k
Kimi tokenizer
```

可以本地计算。

---

## Level 3：Universal heuristic

如果：

- 不知道 provider
- 不知道 model
- 不想加载 tokenizer
- 多模型动态切换
- 浏览器环境
- 性能敏感

就使用：

```text
TEL-based universal estimator
```

本文主要研究的就是 Level 3。

---

# 29. 建议不要只返回一个 token 数

最初容易设计成：

```ts
estimateTokens(text): number
```

但经过调研，更合理的 API 是：

```ts
estimateTokens(text)
```

返回：

```ts
{
  expected: 1832,
  safe: 2360
}
```

其中：

```text
expected
```

用于：

- UI 显示
- token statistics
- cost preview
- 一般日志

而：

```text
safe
```

用于：

- context window 判断
- chunking
- compaction threshold
- truncation
- 是否允许追加大型 tool result

---

# 30. 推荐的 Expected TEL

综合：

- OpenAI
- Gemini
- DeepSeek
- GLM
- Claude tokenizer 变化
- Kimi K2 实测
- tokenx
- OpenCode

本次调研建议：

| 类型 | Expected TEL |
|---|---:|
| 普通 Latin prose | **0.27** |
| Han / 中文汉字 | **0.62** |
| Kana | **0.74** |
| 连续数字 | **0.34** |
| 普通 punctuation | **0.50** |
| code operators / punctuation | **0.55** |
| URL | **0.35** |
| UUID / hash / 高熵 ASCII | **0.50** |
| Emoji | **1.8 / codepoint** |
| 其他 Unicode | **1.0** |

其中最核心的两个参数：

```text
Latin prose ≈ 0.27 token / char
Han         ≈ 0.62 token / char
```

---

# 31. 为什么普通英文选择 0.27

主要参考：

```text
OpenAI/Gemini   ≈ 0.25
DeepSeek        ≈ 0.30
Claude 新 tokenizer 可能更高
Kimi K2 小样本可能明显更低
```

所以：

```text
0.27
```

比全局：

```text
0.25
```

稍微保守一点，同时仍然接近普通现代英文 tokenizer 的中心。

---

# 32. 为什么中文选择 0.62

目前几个关键点：

```text
Kimi K2 小样本 ≈ 0.52
DeepSeek 官方  ≈ 0.60
GLM 官方       ≈ 0.667
```

因此：

```text
0.62
```

大致处于这个现代中文 tokenizer 范围中间。

这不是“某个模型真实 tokenizer”的表示，而是：

> 跨模型 expected heuristic。

---

# 33. 推荐的 Safe TEL

如果估算结果用于：

```text
是否会爆 context
```

则应更保守。

建议：

| 类型 | Expected | Safe |
|---|---:|---:|
| Latin prose | 0.27 | **0.35** |
| Han | 0.62 | **0.90** |
| Kana | 0.74 | **1.00** |
| digits | 0.34 | **0.40** |
| punctuation | 0.50 | **0.80** |
| code punctuation | 0.55 | **0.80** |
| URL | 0.35 | **0.55** |
| UUID / hash | 0.50 | **0.70** |
| emoji | 1.80 | **2.50** |
| unknown Unicode | 1.00 | **1.25** |

这里的 Safe 并不是严格数学 upper bound。

而是：

> 面向现代主流 tokenizer 的防低估模式。

---

# 34. 为什么不能只做“英文 / 中文”二分类

假设字符串：

```text
用户 ID 是 550e8400-e29b-41d4-a716-446655440000
```

如果简单检测到中文，就把整个字符串按：

```text
0.62
```

计算，也会产生明显误差。

更合理的方法是按 run 分类：

```text
用户
```

→ Han

```text
 ID
```

→ Latin + whitespace

```text
550e8400-e29b-41d4-a716-446655440000
```

→ high-entropy alphanumeric / UUID

因此 estimator 应该：

> 对文本流分类，而不是对整篇文本判断一种 language。

---

# 35. 推荐的一趟扫描算法

整个算法可以做到：

```text
O(n)
```

而且：

```text
零依赖
```

不需要：

- tokenizer vocab
- regex-heavy language detection
- model metadata
- provider information

基本结构：

```ts
for (const codePoint of text) {
  classify(codePoint)
  accumulateTEL()
}
```

但对于：

- digits
- Latin
- URL
- UUID
- hash
- emoji sequence

最好识别连续 run。

---

# 36. 推荐分类

至少识别：

```text
Whitespace
Structured whitespace
Han
Kana
Hangul
Latin
Digit
ASCII punctuation
Code operator
Emoji
Other Unicode
```

然后进一步对 Latin / ASCII run 判断：

```text
URL
UUID
hex/hash
base64-like
普通 prose
```

---

# 37. 数字为什么约 3 digits/token

现代 tokenizer 对：

```text
123456789012345
```

通常不会把每一位都做一个 token。

例如现代 BPE 经常会形成：

```text
123
456
789
...
```

因此：

```text
ceil(digitCount / 3)
```

是一个非常便宜而且实用的 heuristic。

tokenx 当前也是类似处理：

```ts
Math.ceil(segment.length / 3)
```

这也与 Kimi 小样本：

```text
30 digits -> 10 tokens
```

完全一致。

因此数字可以直接：

```text
TEL ≈ 0.333
```

---

# 38. UUID / hash 为什么需要独立处理

例如：

```text
550e8400-e29b-41d4-a716-446655440000
```

这种文本具有：

- 很少自然语言 merge
- 很多数字
- 随机字母
- punctuation
- 高 entropy

因此 compression 通常明显差于普通英文 prose。

Kimi K2 小样本中：

```text
36 chars
18 tokens
```

即：

```text
TEL = 0.5
```

所以如果把 UUID 当普通英文：

```text
0.27
```

会低估接近一倍。

建议：

```text
UUID / hash expected ≈ 0.50
safe ≈ 0.70
```

---

# 39. URL 为什么需要单独处理

URL，例如：

```text
https://example.com/api/v1/users?id=12345&sort=created_at
```

具有：

- protocol
- domain
- slash
- punctuation
- query parameters
- snake_case
- digits

因此不能按纯英文文章计算。

本次 Kimi 小样本：

```text
TEL ≈ 0.314
```

可以把跨模型 expected 适当抬高到：

```text
0.35
```

safe：

```text
0.55
```

---

# 40. Emoji 是最危险的字符类型之一

一个视觉上的 emoji：

```text
👨‍👩‍👧‍👦
```

可能由多个 Unicode code points 构成：

- emoji
- zero width joiner
- emoji modifier
- variation selector

tokenizer 又可能进一步拆成多个 token。

所以：

```text
1 emoji = 1 token
```

并不安全。

本次 Kimi K2 小样本出现过：

```text
14 codepoints -> 28 tokens
```

即：

```text
2 tokens / codepoint
```

虽然不能把这作为普遍平均值，但足以证明 emoji 必须单独处理。

推荐：

```text
expected = 1.8
safe     = 2.5
```

---

# 41. Whitespace 不应该简单按字符收费

普通英文：

```text
hello world
```

中的空格经常会 merge 到邻近 token 中。

因此：

```text
每个 space = 1 token
```

显然会高估。

tokenx 当前做法是：

```text
普通 whitespace -> 0
```

但：

```text
indentation
blank lines
structured whitespace
```

可能额外计 token。

这个思路值得借鉴。

推荐：

```text
普通单空格：
≈ 0 TEL
```

对于：

```text
\n
\n\n
\t
    indentation
```

可以按 run 额外增加少量 structural token。

---

# 42. Code 的特殊性

代码同时包含：

- 高频关键词
- identifiers
- punctuation
- operators
- indentation
- strings
- UUID/hash
- path
- camelCase
- snake_case

例如：

```ts
const result = await client.fetchUserById(userId)
```

现代 tokenizer 对：

```text
const
await
client
fetch
User
By
Id
```

可能具有很多 merge。

但：

```text
=> {} [] () !== ?? ?. ::
```

又具有完全不同的 tokenization。

因此：

> 不应该给整段代码统一一个 TEL。

更简单的做法是：

- identifier / Latin run → Latin heuristic
- digit run → digit heuristic
- punctuation → code punctuation heuristic
- indentation → structured whitespace heuristic

这已经能得到不错的近似。

---

# 43. Tool calls / JSON 的一个关键问题

实际 context 不是只有用户可见的正文。

例如：

```json
{
  "role": "assistant",
  "tool_calls": [
    {
      "function": {
        "name": "search_files",
        "arguments": "{\"path\":\"src\"}"
      }
    }
  ]
}
```

真正进入模型 context 的内容可能包括：

- role
- tool name
- arguments
- JSON structure
- system prompt
- tool definitions
- tool result
- schema
- provider chat template

所以如果只计算：

```text
用户输入文本
```

上下文估算会天然偏低。

---

# 44. 推荐借鉴 OpenCode 的原则

如果 estimator 本身只接收 string，可以让上层先：

```ts
JSON.stringify(messages)
```

然后：

```ts
estimateTokens(serialized)
```

同样：

```ts
estimateTokens(JSON.stringify(tools))
```

这至少会把：

- JSON key
- JSON punctuation
- tool arguments
- role

包含进去。

---

# 45. 推荐借鉴 Cherry Studio 的更高级方法

如果上层知道 provider representation，则最好：

```text
UI messages
    ↓
convert
    ↓
真正准备送给 provider 的 messages
    ↓
estimate
```

也就是说：

> estimator 本身保持模型无关；representation conversion 由上层完成。

这样的职责划分最干净。

---

# 46. 推荐 API 设计

最基础：

```ts
interface TokenEstimate {
  expected: number
  safe: number

  characters: number

  expectedTokensPerChar: number
  safeTokensPerChar: number
}
```

例如：

```ts
estimateTokens(text)
```

返回：

```ts
{
  expected: 1832,
  safe: 2360,

  characters: 5327,

  expectedTokensPerChar: 0.344,
  safeTokensPerChar: 0.443
}
```

---

# 47. 如果只想返回一个数字

可以：

```ts
estimateTokens(text, {
  mode: "expected"
})
```

或者：

```ts
estimateTokens(text, {
  mode: "safe"
})
```

使用建议：

| 场景 | mode |
|---|---|
| UI 显示 token | expected |
| 日志 | expected |
| cost preview | expected |
| context window 判断 | safe |
| chunking | safe |
| truncation | safe |
| auto-compaction | safe |

---

# 48. 一个简单的实现草图

下面不是最终实现，只表达算法结构：

```ts
type Mode = "expected" | "safe"

const WEIGHTS = {
  expected: {
    latin: 0.27,
    han: 0.62,
    kana: 0.74,
    digit: 0.34,
    punctuation: 0.50,
    codePunctuation: 0.55,
    url: 0.35,
    highEntropy: 0.50,
    emoji: 1.80,
    other: 1.00,
  },

  safe: {
    latin: 0.35,
    han: 0.90,
    kana: 1.00,
    digit: 0.40,
    punctuation: 0.80,
    codePunctuation: 0.80,
    url: 0.55,
    highEntropy: 0.70,
    emoji: 2.50,
    other: 1.25,
  }
} as const
```

---

# 49. 一个重要优化：run-based，而不是 char-based

如果逐字符计算：

```text
123456
```

按：

```text
6 × 0.34
```

得到：

```text
2.04
```

已经不差。

但更准确和稳定的方法是识别：

```text
digit run
```

直接：

```ts
Math.ceil(length / 3)
```

同理：

```text
URL
UUID
hex string
emoji sequence
```

都应该按 run 处理。

因此最终算法应该是：

```text
Unicode scan
    ↓
segment into lightweight runs
    ↓
classify run
    ↓
estimate tokens
```

而不是复杂 NLP tokenizer。

---

# 50. 模型无关 TEL 的设计哲学

最后建议明确把目标写进项目 README：

> This estimator does not reproduce any specific model tokenizer.

它做的是：

```text
model-agnostic approximation
```

目标：

1. 极低 CPU 开销
2. O(n)
3. 零大词表依赖
4. 跨平台
5. 支持中英文 / Unicode
6. 不严重低估中文
7. 对 code / URL / UUID / emoji 有基本感知
8. 用于 context budgeting，而非 billing

---

# 51. 不应该承诺什么

不要声称：

```text
误差永远 ±5%
```

也不要声称：

```text
兼容所有模型 tokenizer
```

更合理的是：

> 对现代主流 tokenizer 给出稳定的、低成本的近似，并提供 expected 与 conservative safe 两种模式。

---

# 52. 如果需要进一步提高准确率

未来可以加入轻量校准机制。

例如真实 API 返回：

```json
{
  "usage": {
    "input_tokens": 8312
  }
}
```

而本地之前预测：

```text
expected = 7600
```

可以记录：

```text
ratio = 8312 / 7600
      ≈ 1.094
```

对该 provider / model 建立 EWMA：

```text
modelCorrectionFactor = 1.07
```

以后：

```text
prediction =
universalEstimate × modelCorrectionFactor
```

这样 estimator 核心仍然：

```text
模型无关
```

但应用层可以自动从真实 usage 做：

```text
online calibration
```

这个方案可能比内置几十种 tokenizer 更实用。

---

# 53. 最推荐的最终架构

```text
                   ┌──────────────────────┐
                   │   Input messages     │
                   └──────────┬───────────┘
                              │
                              ▼
                ┌─────────────────────────┐
                │ Provider representation │
                │  serialization/conversion
                └────────────┬────────────┘
                             │
                  ┌──────────┴──────────┐
                  │                     │
                  ▼                     ▼
       Exact tokenizer available?    No tokenizer
                  │                     │
             yes  │                     │
                  ▼                     ▼
          exact tokenizer        Universal TEL
                  │                     │
                  └──────────┬──────────┘
                             ▼
                    preflight estimate
                             │
                             ▼
                     send API request
                             │
                             ▼
                     provider usage
                             │
                             ▼
                   actual token count
                             │
                             ▼
              optional online calibration
```

---

# 54. 最终结论

本次调研后的核心结论可以压缩成以下几点。

## 结论一

传统：

```text
1 token ≈ 4 chars
```

本质上主要是：

```text
英文自然语言 heuristic
```

不适合直接用于中文。

---

## 结论二

现代中文 tokenizer 的自然文本比例大致集中在：

```text
0.5 ~ 0.7 token / 汉字
```

本次关键数据：

```text
Kimi K2 小样本 ≈ 0.52
DeepSeek 官方  ≈ 0.60
GLM 官方       ≈ 0.667
```

因此跨模型 expected 推荐：

```text
Han TEL ≈ 0.62
```

---

## 结论三

现代模型内部也会更换 tokenizer。

Claude 4.7+ 就出现了同样文本：

```text
约 +30% tokens
```

的 tokenizer 代际变化。

因此固定一个：

```text
chars/token
```

永远无法精确代表所有现代模型。

---

## 结论四

对于 universal estimator：

> 按“文本类型”分类，比按“模型厂商”分类更重要。

至少应该区分：

```text
Latin
Han
Kana
digits
punctuation
URL
UUID/hash
emoji
unknown Unicode
whitespace
```

---

## 结论五

OpenCode 当前：

```text
chars / 4
```

优点是极其简单和便宜。

但对中文会严重低估。

---

## 结论六

OpenCode 很值得借鉴的一点是：

```ts
estimate(JSON.stringify(value))
```

即：

> 对尽量接近真实 context 的 representation 做估算。

---

## 结论七

Cherry Studio 当前采用更加完善的分层方法：

```text
能 remote exact count → exact
有真实 tokenizer → tokenizer
没有 tokenizer → tokenx heuristic
```

这是很合理的架构。

---

## 结论八

tokenx 已经证明：

> 不加载 tokenizer，也完全可以通过字符类别获得明显优于 `/4` 的结果。

但 tokenx 的：

```text
Han = 1 token/char
```

更多偏向 safe estimation，而不是现代中文 tokenizer 的 expected value。

---

## 结论九

因此最推荐的 Universal TEL：

### Expected

```text
Latin prose           0.27
Han                   0.62
Kana                  0.74
Digit run             ~0.34
ASCII punctuation     0.50
Code punctuation      0.55
URL                   0.35
UUID / hash           0.50
Emoji                 1.80
Other Unicode         1.00
```

### Safe

```text
Latin prose           0.35
Han                   0.90
Kana                  1.00
Digits                0.40
Punctuation           0.80
URL                   0.55
UUID / hash           0.70
Emoji                 2.50
Other Unicode         1.25
```

---

# 55. 一句话设计建议

如果最终要实现这个库，我会选择：

> **一个约 100 行左右、零依赖、O(n) 的 Unicode run scanner，同时返回 `expectedTokens` 和 `safeTokens`；模型 API 返回真实 usage 后，上层永远以真实 usage 为准。**

它不会比任何真实 tokenizer 更准确。

但作为：

```text
跨模型 preflight context estimator
```

会比：

```text
text.length / 4
```

健壮得多，同时又不会引入几 MB 甚至几十 MB tokenizer vocab。

---

# 56. 主要参考资料

## DeepSeek

Token 使用量：

```text
https://api-docs.deepseek.com/zh-cn/quick_start/token_usage
```

---

## GLM / Z.ai

Token 参数概念：

```text
https://docs.z.ai/guides/overview/concept-param
```

Tokenizer API：

```text
https://docs.z.ai/api-reference/tools/tokenizer
```

---

## OpenAI

Tokenizer：

```text
https://platform.openai.com/tokenizer
```

tiktoken：

```text
https://github.com/openai/tiktoken
```

---

## Google Gemini

Token 文档：

```text
https://ai.google.dev/gemini-api/docs/tokens
```

---

## Anthropic Claude

Token counting：

```text
https://platform.claude.com/docs/en/build-with-claude/token-counting
```

---

## Kimi

Kimi K2：

```text
https://github.com/moonshotai/Kimi-K2
```

Kimi K3 config：

```text
https://huggingface.co/moonshotai/Kimi-K3/blob/main/config.json
```

---

## Cherry Studio

项目：

```text
https://github.com/CherryHQ/cherry-studio
```

重点源码：

```text
src/main/features/apiGateway/routes/messages.ts

src/main/features/apiGateway/tokens/estimateAnthropicRequestTokens.ts

src/main/ai/tokens/textTokenizer.ts

src/main/ai/tokens/profiles.ts
```

---

## tokenx

项目：

```text
https://github.com/johannschopplich/tokenx
```

关键源码：

```text
src/index.ts
src/segments.ts
```

---

## OpenCode

项目：

```text
https://github.com/anomalyco/opencode
```

基础 token estimator：

```text
packages/core/src/util/token.ts
```

Compaction：

```text
packages/core/src/session/compaction.ts
```

---

# 57. 数据可信度说明

本文中的数据分为三种。

### A. 官方明确数据

例如：

```text
DeepSeek 中文 ≈ 0.6 token/char
GLM 中文 ≈ 1 token / 1.5 chars
OpenAI 英文 ≈ 1 token / 4 chars
Gemini ≈ 1 token / 4 chars
Claude 新 tokenizer ≈ +30% tokens
```

这些可作为主要依据。

### B. 公开 tokenizer 实测

例如：

```text
Kimi K2 中文 ≈ 0.52
```

属于本次小样本实测。

仅用于了解数量级，不应该宣传为官方长期平均值。

### C. 本文推荐值

例如：

```text
Latin expected = 0.27
Han expected   = 0.62
Han safe       = 0.90
```

属于：

> 综合多个现代 tokenizer 后，为 Universal TEL estimator 设计的工程参数。

它们不是任何一家模型厂商公布的 tokenizer 规格。

---

# 58. 最后的原则

准确 token 计数：

```text
provider tokenizer > local exact tokenizer > TEL heuristic
```

但在不知道模型、不能加载 tokenizer、需要极低成本 preflight estimation 时：

```text
Unicode-aware TEL
```

是明显优于：

```text
chars / 4
```

的方案。

最重要的不是追求伪精确，而是做到：

```text
便宜
稳定
语言感知
内容类型感知
不严重低估
可持续校准
```

这才是一个通用 token 长度预测器真正应该解决的问题。
