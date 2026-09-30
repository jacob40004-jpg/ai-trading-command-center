"""Minimal client for Meta's Muse Spark via the OpenAI-compatible Meta Model API."""
import os
import sys

from openai import OpenAI

BASE_URL = "https://api.meta.ai/v1"
DEFAULT_MODEL = "muse-spark-1.1"


def get_client() -> OpenAI:
    api_key = os.environ.get("MODEL_API_KEY")
    if not api_key:
        sys.exit("MODEL_API_KEY is not set. Add it to your environment or .env file.")
    # The OpenAI SDK reads OPENAI_API_KEY by default, so pass the Meta key explicitly.
    return OpenAI(base_url=BASE_URL, api_key=api_key)


def ask(prompt: str) -> str:
    resp = get_client().responses.create(
        model=os.environ.get("MUSE_MODEL") or DEFAULT_MODEL,
        input=prompt,
    )
    return resp.output_text


if __name__ == "__main__":
    print(ask(" ".join(sys.argv[1:]) or "Say hello in one sentence."))
