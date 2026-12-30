# Qwen2.5-0.5B 微调方案（IoT 工具调用 / 数据问答）

> 目标不是「让模型更懂 IoT」，而是**让模型稳定地：选对工具、填对参数、把工具结果说成人话**。
> 实时数据永远由 MCP 提供，微调只改变行为。
>
> **训练机：RTX 4060（8GB 显存，含笔记本版）**。0.5B 在 8GB 上非常宽裕，不需要 4bit 量化；
> 同一张卡也可以直接训 1.5B（见 3.3），建议两者各训一次对比。

## 0. 先判断值不值得微调

微调之前先量基线，否则投入无法证伪。用 30～50 条真实问题（覆盖最新/历史/预测/概览/闲聊）跑一遍，
记录四项：

| 指标 | 怎么量 | 当前门槛 |
|---|---|---|
| 工具选择正确率 | 期望工具 vs 实际调用 | ≥ 95% |
| 参数正确率 | device_id / 时间区间 / steps | ≥ 90% |
| 事实一致率 | 回答里的数字能否在工具结果中找到 | **必须 100%** |
| 格式合规率 | 是否一句话中文、无 Markdown | ≥ 98% |

**关键前提**：现在 `agent-server.js` 默认走「确定性取数 + 模板成句」，事实一致率已经是 100%。
所以真正要提升的是**表述自然度**；判断标准变成：日志里
`[Agent] 模型成句与实测数据不一致，改用模板答案` 出现的频率有多高。
如果这条日志很少出现，说明模型润色基本可用，微调收益有限。

## 1. 数据从哪来（三种，按性价比排）

### 1.1 程序化合成（几分钟出几百条，先做这个）
工具调用部分**可以 100% 合成**，因为「正确答案」由工具 schema 唯一决定：

- 问法模板库：每个意图 15～30 种中文说法（含口语、省略、错别字）
- 设备/时间组合：dust + node_1..7 × 最近 1h/24h/昨天/本周
- 生成 (问题, 期望 tool_call) 对，**不需要模型参与**

### 1.2 真实轨迹回收（最有价值）
在 `agent-server.js` 的 `/api/agent/chat` 里加一行 JSONL 落盘：

```js
const fs = require('fs');
const LOG = process.env.AGENT_TRACE_LOG || '/opt/iot-backend/logs/trace.jsonl';
function logTrace(entry) {
  try { fs.appendFileSync(LOG, JSON.stringify(entry) + '\n'); } catch (err) {}
}
// 在 handleAgentChat 返回前调用：
// logTrace({ t: Date.now(), q: userInput, kind: intent.kind, device: intent.deviceId,
//            toolData: collected && collected.data, answer, phrased: Boolean(phrased) });
```

真实问法 + 真实失败样本是合成数据给不了的。跑 1～2 周即可累积几百条。

### 1.3 大模型改写扩充
把种子问题丢给云端 7B/14B，改写成 10 种口语说法，再用工具执行校验答案，通过才入库。

### 规模与配比

| 数量 | 说明 |
|---|---|
| 300～500 | 能学会格式，边界易翻车 |
| **800～1500** | **推荐**，够用且不易过拟合 |
| 3000+ | 对 0.5B 收益递减 |

配比：55% 单工具轨迹、20%「给 JSON 结果→生成一句话」、10% 多工具/概览、**15% 负样本**
（无数据、设备离线、区间超 31 天、对 dust 要预测、纯闲聊）。没有负样本，模型会对所有问题都硬调工具。

## 2. 数据格式（最容易踩坑的一步）

训练时必须与 llama.cpp `--jinja` 推理时的模板**完全一致**。最稳的做法：不手写模板，直接让 tokenizer 渲染：

```python
from transformers import AutoTokenizer
tok = AutoTokenizer.from_pretrained("Qwen/Qwen2.5-0.5B-Instruct")

sample = {
  "tools": [{"type": "function", "function": {"name": "get_latest_data",
             "description": "读取设备最新数据", "parameters": {...}}}],
  "messages": [
    {"role": "system", "content": "你是一名工地环境监测数据助手……"},
    {"role": "user", "content": "节点1现在状态如何？"},
    {"role": "assistant", "content": "", "tool_calls": [
        {"type": "function", "function": {"name": "get_latest_data",
         "arguments": "{\"device_id\":\"node_1\"}"}}]},
    {"role": "tool", "tool_call_id": "call_1", "name": "get_latest_data",
     "content": "{\"device_id\":\"node_1\",\"found\":true,\"online\":true,\"data\":{...}}"},
    {"role": "assistant", "content": "节点1在线。温度19.4°C、湿度51.2%、PM2.5 31.6μg/m³。"},
  ],
}

text = tok.apply_chat_template(sample["messages"], tools=sample["tools"],
                               tokenize=False, add_generation_prompt=False)
# 存成 JSONL: {"text": text}
```

要点：
- `arguments` 是**字符串**，不是对象；`tool_calls` 放 assistant 消息里；
- 每条样本先用 `apply_chat_template(..., tools=...)` 渲染成纯文本，训练框架只需要一个 `text` 字段，
  这样不依赖任何框架的「函数调用数据集」私有格式；
- 渲染结果里必须能看到 `<tool_call>` 之类的结构，否则说明模板不支持 tools，训练出来的模型不会调工具。

## 3. 训练（RTX 4060 / 8GB）

### 3.1 环境准备（Windows 原生即可）

```powershell
conda create -n iotft python=3.10 -y
conda activate iotft
pip install torch --index-url https://download.pytorch.org/whl/cu121
python -c "import torch;print(torch.__version__, torch.cuda.is_available(), torch.cuda.get_device_name(0))"
# 期望：2.x.x+cu121 True NVIDIA GeForce RTX 4060
```

显存占用随时看：`nvidia-smi -l 1`。

> **不需要 bitsandbytes**：0.5B 用 bf16 LoRA 就够，而 bitsandbytes 在原生 Windows 上最容易出问题。
> 只有训 1.5B 的 4bit 版本时才需要它，那时建议走 WSL2。

### 3.2 路线 A：LLaMA-Factory（推荐，最省心）

```powershell
git clone https://github.com/hiyouga/LLaMA-Factory
cd LLaMA-Factory
pip install -e .[torch,metrics]
```

把数据集放到 `data/iot_tools.jsonl`（每行一个 `{"text": "..."}`），并在 `data/dataset_info.json` 里登记：

```json
"iot_tools": { "file_name": "iot_tools.jsonl", "columns": { "prompt": "text" } }
```

`train_qwen05.yaml`（8GB 显存下的保守配置）：

```yaml
model_name_or_path: Qwen/Qwen2.5-0.5B-Instruct
stage: sft
do_train: true
finetuning_type: lora
lora_rank: 16
lora_alpha: 32
lora_dropout: 0.05
lora_target: all
dataset: iot_tools
template: qwen
cutoff_len: 1024
preprocessing_num_workers: 4
per_device_train_batch_size: 4
gradient_accumulation_steps: 4
learning_rate: 1.0e-4
num_train_epochs: 3
lr_scheduler_type: cosine
warmup_ratio: 0.05
bf16: true
gradient_checkpointing: true
logging_steps: 10
save_strategy: epoch
output_dir: saves/qwen05-iot
```

```powershell
llamafactory-cli train train_qwen05.yaml
```

1200 条样本、3 epoch 在 4060 上大致 **10～20 分钟**（有效 batch = 4×4 = 16，约 900 步）。
显存峰值约 3～4GB，还有余量可以调大 `cutoff_len` 或 batch。

> 这张卡理论上也能对 0.5B 做**全参微调**（bf16 权重 1GB + 梯度 1GB + Adam 状态 4GB ≈ 6GB，
> 叠加激活值逼近 8GB），但没必要：格式学习用 LoRA 足够，速度快十倍且随时可回退。
>
> LLaMA-Factory 版本迭代较快，若 `dataset_info.json` 的 `columns` 映射在你的版本上报错，
> 改用 PEFT 或 trl 直接读同一个 `{"text": ...}` 文件即可——数据已经渲染成纯文本，与框架无关。

### 3.3 路线 B：顺手把 1.5B 也训一遍（强烈建议对比）

同一张卡完全够，但要用 4bit：

```yaml
model_name_or_path: Qwen/Qwen2.5-1.5B-Instruct
quantization_bit: 4
per_device_train_batch_size: 2
gradient_accumulation_steps: 8
learning_rate: 2.0e-4
num_train_epochs: 3
bf16: true
gradient_checkpointing: true
# 其余同上
```

约 **40～90 分钟**，显存峰值 6～7GB。1.5B 的指令理解明显强于 0.5B，很可能训完一轮就不用再纠结 0.5B 了。

> 4bit 需要 bitsandbytes；原生 Windows 若报错，改用 WSL2：
> `wsl --install`，然后在 WSL 里装 CUDA 版 torch（流程同上）。

### 3.4 路线 C：不训练，直接换 1.5B
如果只是想要更强的理解力、不想折腾训练数据，直接换 `Qwen2.5-1.5B-Instruct` 的 q4 GGUF 也可能够用。
代价是服务器 2 核 2G 上推理慢 2～3 倍，先实测响应时间再决定。

### 3.5 训练完怎么判断好不好

看 loss 只是参考，真正要看的是**润色被采纳的比例**：

1. 把 LoRA 合并后的模型在本地起一个 llama-server（参数同服务器）；
2. `AGENT_MODEL_PHRASING=1 LOCAL_LLM_URL=http://127.0.0.1:8081/v1/chat/completions` 跑评测集；
3. 统计日志里 `改用模板答案` 的次数——**越少越好**，这比 loss 曲线有意义。

## 4. 合并、转 GGUF、量化

```bash
# 合并 LoRA（Windows 上在 LLaMA-Factory 目录执行，或用其 export 功能）
python -c "
from peft import PeftModel
from transformers import AutoModelForCausalLM
m = AutoModelForCausalLM.from_pretrained('Qwen/Qwen2.5-0.5B-Instruct')
m = PeftModel.from_pretrained(m, 'saves/qwen05-iot').merge_and_unload()
m.save_pretrained('merged', safe_serialization=True)"

# 转 GGUF 并量化（llama.cpp 在服务器或本地均可）
python convert_hf_to_gguf.py merged --outfile iot-qwen05-f16.gguf --outtype f16
llama-quantize iot-qwen05-f16.gguf iot-qwen05-q4_k_m.gguf Q4_K_M
```

> 直传服务器也行：`scp iot-qwen05-q4_k_m.gguf root@<YOUR_SERVER_IP>:/opt/iot-llm/models/`

## 5. 部署与灰度

1. 新模型放到 `/opt/iot-llm/models/`，改 `iot-llm.service` 的 `-m` 路径，`-c 2048`；
2. **先不要切** `AGENT_TOOL_MODE`，保持 `auto`，观察新模型的润色是否更容易通过数值校验：
   `grep -c '改用模板答案' /var/log/iot-agent.log` 应显著下降；
3. 稳定运行 3～5 天后，再试 `AGENT_TOOL_MODE=llm`，对比两组的工具选择/参数准确率与平均耗时；
4. 任何异常立即改回 `auto`——确定性路径始终是安全网。

## 6. 评测与验收

```bash
# 用独立评测集（不参与训练）逐条打真实接口
node scripts/eval-agent.mjs --set eval.jsonl --mode auto
node scripts/eval-agent.mjs --set eval.jsonl --mode llm
```

门槛：工具名 ≥95%、参数 ≥90%、事实一致 100%（有校验兜底）、格式 ≥98%、P95 延迟可接受。
不达标就不要切 `llm` 模式。

## 7. 常见坑

| 坑 | 症状 | 处理 |
|---|---|---|
| 训练/推理模板不一致 | 训完不吐 `tool_calls`，只在正文里写 JSON | 用 `apply_chat_template` 渲染，不要手写模板 |
| `arguments` 写成对象 | 解析失败、参数丢失 | 必须是 JSON **字符串** |
| 量化后触发率下降 | q4 之后偶尔不调工具 | 先在 f16 上验收，再量化对比；必要时 q5_K_M |
| 没有负样本 | 任何问题都硬调工具 | 15% 负样本 |
| 过拟合到某个问法 | 换个说法就失灵 | 问法模板要多样，加口语/省略 |
| 只训「怎么答」不训「何时调」 | 该调工具时直接编 | 轨迹里必须包含 tool 消息 |
| Windows 装 bitsandbytes 失败 | `Could not find module ...` | 0.5B 不需要它；要训 1.5B 4bit 就换 WSL2 |
| CUDA OOM | 显存不足 | 降 `cutoff_len` 到 768、batch 到 2、开 `gradient_checkpointing` |
| 显存没吃满但很慢 | 数据在 CPU 上反复搬运 | `preprocessing_num_workers` 调大，确保 `bf16: true`（4060 支持 bf16） |
