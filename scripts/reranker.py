"""一次只对同一问题的候选打分，stdout 只返回按输入次序排列的原始 logits。"""

import fcntl
from functools import lru_cache
import json
import os
from pathlib import Path
import sys
import tempfile

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

# The installed app and development checkout share the same local model beside its venv.
MODEL = Path(sys.prefix).parent / "model" if Path(sys.prefix).name == ".venv" else (
    Path(__file__).resolve().parents[1] / ".reading-rag" / "reranker" / "model"
)
BATCH_SIZE = 4


@lru_cache(maxsize=1)
def load_model():
    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(MODEL, local_files_only=True, trust_remote_code=False)
    model = AutoModelForSequenceClassification.from_pretrained(
        MODEL, local_files_only=True, trust_remote_code=False, use_safetensors=True, dtype=torch.float32
    ).eval()
    return torch, tokenizer, model


def score(question: str, passages: list[str]) -> list[float]:
    torch, tokenizer, model = load_model()
    scores = []
    with torch.inference_mode():
        for start in range(0, len(passages), BATCH_SIZE):
            batch = passages[start : start + BATCH_SIZE]
            # 每条正文与问题一起编码。仅补齐当前小批次，超长时拒绝，避免截掉答案。
            inputs = tokenizer(
                [question] * len(batch), batch, padding=True, truncation=False, return_tensors="pt"
            )
            if inputs.input_ids.shape[1] > tokenizer.model_max_length:
                raise ValueError("输入超过模型长度限制")
            logits = model(**inputs).logits
            if logits.shape != (len(batch), 1):
                raise ValueError("模型输出形状异常")
            scores.extend(logits[:, 0].tolist())
    return scores


def respond(request) -> None:
    question, passages = request["question"], request["passages"]
    if not (
        isinstance(question, str) and question.strip() and len(question) <= 1000
        and isinstance(passages, list) and 1 <= len(passages) <= 30
        and all(isinstance(p, str) and p.strip() for p in passages)
    ):
        raise ValueError("输入无效")
    print(json.dumps(score(question, passages), allow_nan=False), flush=True)


def main() -> None:
    # Both the one-shot desktop scorer and the service take this lock before
    # importing Torch. Keep the file in place so concurrent processes agree on its inode.
    lock = Path(tempfile.gettempdir()) / f"reading-assistant-reranker-{os.getuid()}.lock"
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if sys.argv[1:] == ["--worker"]:
            while True:
                line = sys.stdin.buffer.readline(1024 * 1024)
                if not line:
                    break
                if not line.endswith(b"\n"):
                    raise ValueError("输入过长")
                respond(json.loads(line))
                del line
        else:
            respond(json.load(sys.stdin.buffer))
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # 不把问题、正文、环境或第三方库异常传出子进程。
        sys.exit("本机 BGE 重排序失败，请核对安装与输入。")
