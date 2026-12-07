# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["babeldoc==0.8.1", "ctranslate2==4.6.0", "sentencepiece==0.2.1", "setuptools==80.9.0"]
# ///

import asyncio
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from collections import Counter
from pathlib import Path

import ctranslate2
import sentencepiece
import pymupdf
from babeldoc.docvision.doclayout import DocLayoutModel
from babeldoc.format.pdf import high_level
from babeldoc.format.pdf.translation_config import TranslationConfig, WatermarkOutputMode
from babeldoc.translator.translator import BaseTranslator, set_translate_rate_limiter


MODEL_URL = "https://data.argosopentech.com/argospm/v1/translate-en_zh-1_9.argosmodel"
MODEL_SHA256 = "433e7c4f034d87fbe2353161e05f18646d7999452f801a4e1f0378522b9850ab"
PROTECTED = re.compile(r"(\{v\d+\}|(?<!\w)(?:[A-Z]{2,}[A-Z0-9_/-]*|[A-Z][A-Z0-9_/-]*\d[A-Z0-9_/-]*)\b|[+\-−]?\d+(?:\.\d+)?)")
NUMBER = re.compile(r"\d+(?:\.\d+)?")


def ready_model(cache):
    model = cache / "en-zh-1.9"
    if (model / "ready").is_file():
        return model
    if model.exists():
        model = cache / "en-zh-1.9-verified"
        if (model / "ready").is_file():
            return model
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="argos-", dir=cache) as tmp:
        staged = Path(tmp) / "model"
        staged.mkdir()
        archive = cache / "en-zh.argosmodel"
        if not archive.is_file() or hashlib.sha256(archive.read_bytes()).hexdigest() != MODEL_SHA256:
            archive = Path(tmp) / "en-zh.argosmodel"
            with urllib.request.urlopen(MODEL_URL, timeout=60) as response, archive.open("wb") as file:
                shutil.copyfileobj(response, file, 64 * 1024)
            if hashlib.sha256(archive.read_bytes()).hexdigest() != MODEL_SHA256:
                raise ValueError("English–Chinese model checksum does not match")
        with zipfile.ZipFile(archive) as package:
            for member in package.namelist():
                relative = Path(member).parts[1:]
                if not relative or ".." in relative or member.endswith("/"):
                    continue
                if relative[0] not in {"model", "sentencepiece.model", "README.md"}:
                    continue
                destination = staged.joinpath(*relative)
                destination.parent.mkdir(parents=True, exist_ok=True)
                with package.open(member) as data, destination.open("wb") as file:
                    shutil.copyfileobj(data, file)
        (staged / "ready").touch()
        try:
            staged.rename(model)
        except OSError:
            if not (model / "ready").is_file():
                raise
    return model


class LocalTranslator(BaseTranslator):
    name = "trove-argos-1.9"
    model = "argos-en-zh-1.9"

    def __init__(self, model, workers=1):
        super().__init__("en", "zh", ignore_cache=False)
        self.encoder = sentencepiece.SentencePieceProcessor(model_proto=(model / "sentencepiece.model").read_bytes())
        # The native Windows model loaders can reject non-ASCII absolute paths.
        working_directory = Path.cwd()
        try:
            os.chdir(model)
            self.engine = ctranslate2.Translator("model", device="cpu", inter_threads=workers, intra_threads=2)
        finally:
            os.chdir(working_directory)

    def get_formular_placeholder(self, key):
        return f"{{v{key}}}", rf"{{\s*v\s*{key}\s*}}"

    def get_rich_text_left_placeholder(self, key):
        return f"<b{key}>", rf"<\s*b\s*{key}\s*>"

    def get_rich_text_right_placeholder(self, key):
        return f"</b{key}>", rf"<\s*/\s*b\s*{key}\s*>"

    def do_llm_translate(self, text, rate_limit_params=None):
        raise NotImplementedError

    def run_segments(self, segments):
        active = [i for i, text in enumerate(segments) if i % 2 == 0 and re.search(r"[a-zA-Z]{2}", text)]
        tokens = [self.encoder.encode(segments[i].strip(), out_type=str) for i in active]
        if not tokens:
            return "".join(segments)
        results = self.engine.translate_batch(tokens, beam_size=3)
        for i, result in zip(active, results, strict=True):
            source = segments[i]
            translated = self.encoder.decode(result.hypotheses[0]).replace("▁", " ").strip()
            if translated.strip():
                segments[i] = source[:len(source) - len(source.lstrip())] + translated + source[len(source.rstrip()):]
        return "".join(segments)

    def do_translate(self, text, rate_limit_params=None):
        # Formula placeholders are preserved verbatim. Try translating in full sentences first.
        chunks = re.split(r"(\{v\d+\})", text)
        for i in range(0, len(chunks), 2):
            sentences = re.split(r"(?<=[.!?;])(\s+)", chunks[i])
            translated = self.run_segments(sentences)
            if Counter(NUMBER.findall(chunks[i])) != Counter(NUMBER.findall(translated)):
                translated = self.run_segments(PROTECTED.split(chunks[i]))
            if Counter(NUMBER.findall(chunks[i])) == Counter(NUMBER.findall(translated)):
                chunks[i] = translated
        return "".join(chunks)


def translate_pdf(source, job, translator, layout, workers, pages=None):
    job.mkdir(parents=True, exist_ok=True)
    config = TranslationConfig(
        translator=translator,
        input_file=str(source),
        output_dir=str(job),
        working_dir=str(job / "work"),
        capture_stages=True,
        capture_dir=str(job / "capture"),
        doc_layout_model=layout,
        pages=pages,
        only_include_translated_page=False,
        lang_in="en",
        lang_out="zh",
        no_dual=True,
        skip_clean=True,
        min_text_length=4,
        disable_rich_text_translate=True,
        auto_extract_glossary=False,
        pool_max_workers=workers,
        use_rich_pbar=False,
        watermark_output_mode=WatermarkOutputMode.NoWatermark,
    )
    async def run():
        async for event in high_level.async_translate(config):
            if event["type"] == "finish":
                return event["translate_result"]
            if event["type"] == "error":
                raise RuntimeError(event["error"])
            if event["type"] in {"progress_start", "progress_update", "progress_end"}:
                print("PROGRESS " + json.dumps(event), flush=True)
        raise RuntimeError("PDF translation ended without a result")

    result = asyncio.run(run())
    if not result.mono_pdf_path:
        raise RuntimeError("No translated PDF was produced")
    shutil.copyfile(result.mono_pdf_path, job / "translated.pdf")


if __name__ == "__main__":
    if sys.argv[1] == "--stream":
        translator = LocalTranslator(ready_model(Path(sys.argv[2])))
        set_translate_rate_limiter(200)
        for line in sys.stdin:
            request = json.loads(line)
            try:
                result = [translator.translate(text) for text in request["texts"]]
                reply = {"id": request["id"], "translations": result}
            except Exception as error:
                reply = {"id": request["id"], "error": str(error)}
            print("RESULT " + json.dumps(reply), flush=True)
        sys.exit(0)
    if sys.argv[1] == "--text":
        texts = json.load(sys.stdin)
        translator = LocalTranslator(ready_model(Path(sys.argv[2])))
        print("RESULT " + json.dumps([translator.translate(text) for text in texts], ensure_ascii=True), flush=True)
        sys.exit(0)
    source, job = map(Path, sys.argv[1:3])
    priority = int(sys.argv[3])
    cache = Path(sys.argv[4])
    workers = min(4, max(1, (os.cpu_count() or 2) // 4))
    print("MODEL", flush=True)
    translator = LocalTranslator(ready_model(cache), workers)
    print("LAYOUT", flush=True)
    high_level.init()
    # This calls a local model. Bound CPU use by the worker pool instead of a remote-service quota.
    set_translate_rate_limiter(200)
    layout = DocLayoutModel.load_onnx()
    with pymupdf.open(source) as document:
        preview = len(document) > 1 and 1 <= priority <= len(document)
    if preview:
        try:
            translate_pdf(source, job / "preview", translator, layout, workers, str(priority))
        except Exception as error:
            print(f"Priority-page preview unavailable: {error}", file=sys.stderr)
        else:
            print("PREVIEW", flush=True)
    translate_pdf(source, job, translator, layout, workers)
