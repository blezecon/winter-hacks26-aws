"""Low-cost recipe worker for a local llama.cpp server on the VPS.

Polls S3 status objects for jobs at ``processing/video_analysis``, downloads the
saved video and transcript, samples frames with ffmpeg, asks the local Qwen2-VL
server for a recipe, then writes the same artifacts and DynamoDB transitions as
the recipe Lambda. No Bedrock calls and no new AWS compute.
"""

import base64
import json
import os
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from itertools import pairwise
from pathlib import Path
from typing import Any

import boto3
from botocore.exceptions import ClientError

from .schemas import AnalysisResult, Recipe

BUCKET = os.environ["VIDEO_BUCKET"]
TABLE = os.environ["JOB_TABLE"]
REGION = os.environ.get("AWS_REGION", "ap-south-1")
VLM_URL = os.environ.get("VLM_URL", "http://127.0.0.1:8080/v1/chat/completions")
POLL_SECONDS = int(os.environ.get("POLL_SECONDS", "20"))
MAX_FRAMES = int(os.environ.get("MAX_FRAMES", "2"))

PROMPT = """Extract an English recipe from the cooking video frames and transcript.
Use only visible or spoken evidence. Never invent quantities.
title: short dish name.
ingredients: name, quantity as spoken or null, measurement_status stated, estimated, or unknown.
steps: ordered actions with instruction, visual_cue or null, start_seconds, end_seconds, needs_confirmation true when uncertain.
analysis: short string lists and timestamped_observations with start_seconds, end_seconds, observation.
Keep every list short. Return one JSON object only. No markdown or commentary.
"""

OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string", "minLength": 1, "maxLength": 80},
        "ingredients": {
            "type": "array",
            "maxItems": 4,
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "minLength": 1, "maxLength": 40},
                    "quantity": {"anyOf": [{"type": "string", "maxLength": 30}, {"type": "null"}]},
                    "measurement_status": {"type": "string", "enum": ["stated", "estimated", "unknown"]},
                },
                "required": ["name", "quantity", "measurement_status"],
                "additionalProperties": False,
            },
        },
        "steps": {
            "type": "array",
            "minItems": 1,
            "maxItems": 4,
            "items": {
                "type": "object",
                "properties": {
                    "step": {"type": "integer"},
                    "instruction": {"type": "string", "minLength": 1, "maxLength": 100},
                    "visual_cue": {"anyOf": [{"type": "string", "maxLength": 60}, {"type": "null"}]},
                    "start_seconds": {"type": "number", "minimum": 0},
                    "end_seconds": {"type": "number", "minimum": 0},
                    "needs_confirmation": {"type": "boolean"},
                },
                "required": [
                    "step", "instruction", "visual_cue", "start_seconds", "end_seconds", "needs_confirmation",
                ],
                "additionalProperties": False,
            },
        },
        "analysis": {
            "type": "object",
            "properties": {
                "video_actions": {"type": "array", "maxItems": 4, "items": {"type": "string", "maxLength": 40}},
                "gestures": {"type": "array", "maxItems": 4, "items": {"type": "string", "maxLength": 40}},
                "utensils": {"type": "array", "maxItems": 4, "items": {"type": "string", "maxLength": 40}},
                "ingredients_observed": {"type": "array", "maxItems": 4, "items": {"type": "string", "maxLength": 40}},
                "cooking_cues": {"type": "array", "maxItems": 4, "items": {"type": "string", "maxLength": 40}},
                "timestamped_observations": {
                    "type": "array",
                    "maxItems": 4,
                    "items": {
                        "type": "object",
                        "properties": {
                            "start_seconds": {"type": "number", "minimum": 0},
                            "end_seconds": {"type": "number", "minimum": 0},
                            "observation": {"type": "string", "minLength": 1, "maxLength": 100},
                        },
                        "required": ["start_seconds", "end_seconds", "observation"],
                        "additionalProperties": False,
                    },
                },
            },
            "required": [
                "video_actions", "gestures", "utensils", "ingredients_observed", "cooking_cues",
                "timestamped_observations",
            ],
            "additionalProperties": False,
        },
    },
    "required": ["title", "ingredients", "steps", "analysis"],
    "additionalProperties": False,
}


def _s3():
    return boto3.client("s3", region_name=REGION)


def _ddb():
    return boto3.client("dynamodb", region_name=REGION)


def _log(message: str, **fields: Any) -> None:
    print(json.dumps({"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": message, **fields}, ensure_ascii=False), flush=True)


def _get_json(s3: Any, key: str) -> dict | None:
    try:
        return json.loads(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read())
    except ClientError as exc:
        if exc.response["Error"]["Code"] in ("NoSuchKey", "404"):
            return None
        raise


def _put_json(s3: Any, key: str, payload: dict, *, if_none_match: bool = False) -> None:
    options = {"IfNoneMatch": "*"} if if_none_match else {}
    s3.put_object(
        Bucket=BUCKET,
        Key=key,
        Body=json.dumps(payload, ensure_ascii=False).encode(),
        ContentType="application/json",
        **options,
    )


def _unmarshal(item: dict) -> dict:
    def value(raw: dict) -> Any:
        if "S" in raw:
            return raw["S"]
        if "N" in raw:
            return float(raw["N"]) if "." in raw["N"] else int(raw["N"])
        if "BOOL" in raw:
            return raw["BOOL"]
        if "NULL" in raw:
            return None
        if "L" in raw:
            return [value(v) for v in raw["L"]]
        if "M" in raw:
            return {key: value(v) for key, v in raw["M"].items()}
        return raw

    return {key: value(raw) for key, raw in item.items()}


def _get_job(ddb: Any, job_id: str) -> dict | None:
    result = ddb.get_item(TableName=TABLE, Key={"pk": {"S": "job#" + job_id}}, ConsistentRead=True)
    return _unmarshal(result["Item"]) if result.get("Item") else None


def _claim(ddb: Any, job: dict) -> bool:
    now = int(time.time())
    try:
        ddb.update_item(
            TableName=TABLE,
            Key={"pk": {"S": job["pk"]}},
            ConditionExpression=(
                "execution_arn=:arn AND #status=:processing AND #stage=:from "
                "AND deadline>:now AND #ttl>:now AND object_etag=:etag"
            ),
            ExpressionAttributeNames={"#status": "status", "#stage": "stage", "#ttl": "ttl"},
            ExpressionAttributeValues={
                ":arn": {"S": job["execution_arn"]},
                ":processing": {"S": "processing"},
                ":from": {"S": "video_analysis"},
                ":now": {"N": str(now)},
                ":etag": {"S": job["object_etag"]},
                ":to": {"S": "recipe_generation"},
            },
            UpdateExpression="SET #stage=:to",
        )
        return True
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False
        raise


def _finish(ddb: Any, job: dict, status: str, *, code: str | None = None) -> bool:
    names = {"#status": "status", "#stage": "stage", "#ttl": "ttl"}
    values = {
        ":arn": {"S": job["execution_arn"]},
        ":processing": {"S": "processing"},
        ":from": {"S": job["stage"]},
        ":now": {"N": str(int(time.time()))},
        ":etag": {"S": job["object_etag"]},
        ":status": {"S": status},
    }
    expression = "SET #status=:status"
    if status == "completed":
        expression += ", completed_at=:now"
    if code:
        expression += ", failure_code=:code"
        values[":code"] = {"S": code}
    try:
        ddb.transact_write_items(
            TransactItems=[
                {
                    "Update": {
                        "TableName": TABLE,
                        "Key": {"pk": {"S": job["pk"]}},
                        "ConditionExpression": (
                            "execution_arn=:arn AND #status=:processing AND #stage=:from "
                            "AND deadline>:now AND #ttl>:now AND object_etag=:etag"
                        ),
                        "ExpressionAttributeNames": names,
                        "ExpressionAttributeValues": values,
                        "UpdateExpression": expression,
                    }
                },
                {
                    "Delete": {
                        "TableName": TABLE,
                        "Key": {"pk": {"S": job["lock_pk"]}},
                        "ConditionExpression": "job_id=:job AND #ttl>:now",
                        "ExpressionAttributeNames": {"#ttl": "ttl"},
                        "ExpressionAttributeValues": {
                            ":job": {"S": job["job_id"]},
                            ":now": {"N": str(int(time.time()))},
                        },
                    }
                },
            ]
        )
        return True
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "TransactionCanceledException":
            return False
        raise


def _mirror(s3: Any, job_id: str, status: str, stage: str, error: str | None = None) -> None:
    payload = {"job_id": job_id, "status": status, "stage": stage}
    if error:
        payload["error"] = error
    _put_json(s3, f"status/{job_id}.json", payload)


def _candidate_jobs(s3: Any) -> list[str]:
    jobs: list[str] = []
    token = None
    while True:
        options = {"Bucket": BUCKET, "Prefix": "status/"}
        if token:
            options["ContinuationToken"] = token
        result = s3.list_objects_v2(**options)
        jobs.extend(obj["Key"][len("status/") : -5] for obj in result.get("Contents", []) if obj["Key"].endswith(".json"))
        if not result.get("IsTruncated"):
            return jobs
        token = result["NextContinuationToken"]


def _extract_frames(video: Path, directory: Path, limit: int) -> list[Path]:
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(video)],
        capture_output=True,
        text=True,
        check=True,
    )
    duration = max(1.0, float(probe.stdout.strip() or "1"))
    count = min(limit, max(1, int(duration // 20))) if duration >= 20 else min(limit, 2)
    frames = []
    # shortcut: 512px frames cap prompt tokens; raise only with more VPS CPU.
    for index in range(count):
        target = directory / f"frame_{index:02d}.jpg"
        at = duration * (index + 1) / (count + 1)
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{at:.3f}", "-i", str(video), "-vf", "scale=512:-2", "-frames:v", "1", "-q:v", "5", str(target)],
            check=True,
        )
        frames.append(target)
    return frames


def _transcript_text(transcript: dict) -> str:
    words = []
    for item in transcript.get("results", {}).get("items", []):
        if item.get("type") != "pronunciation":
            continue
        word = item.get("alternatives", [{}])[0].get("content", "")
        if word:
            words.append(word)
    return " ".join(words)[:2000]


def _call_vlm(frames: list[Path], evidence: str) -> dict:
    content: list[dict] = []
    for frame in frames:
        encoded = base64.b64encode(frame.read_bytes()).decode()
        content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{encoded}"}})
    content.append({"type": "text", "text": PROMPT + "\nEvidence: " + evidence})
    payload = {
        "model": "qwen2-vl",
        "messages": [{"role": "user", "content": content}],
        "max_tokens": 1200,
        "temperature": 0,
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": "recipe", "strict": True, "schema": OUTPUT_SCHEMA},
        },
    }
    request = urllib.request.Request(
        VLM_URL,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    for attempt in range(2):
        try:
            with urllib.request.urlopen(request, timeout=600) as response:
                body = json.loads(response.read())
            choice = body["choices"][0]
            if choice.get("finish_reason") == "length":
                raise ValueError("Model output hit token limit")
            text = choice["message"]["content"]
            start = text.find("{")
            if start < 0:
                raise ValueError("Model output has no JSON object")
            output, _ = json.JSONDecoder().raw_decode(text[start:])
            return output
        except (urllib.error.HTTPError, urllib.error.URLError) as exc:
            code = getattr(exc, "code", 0)
            retryable = code == 429 or 500 <= code < 600 or code == 0
            if not retryable or attempt == 1:
                raise
            time.sleep(5)


def _string_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(item) for item in value if isinstance(item, (str, int, float)) and str(item).strip()]


def _normalize(output: dict, job_id: str, duration: float) -> tuple[Recipe, AnalysisResult]:
    ingredients = []
    for raw in output.get("ingredients", []):
        if not isinstance(raw, dict):
            continue
        name = str(raw.get("name", "")).strip()
        if not name:
            continue
        quantity = raw.get("quantity")
        if quantity in (None, "", "null"):
            quantity = None
        else:
            quantity = str(quantity)
        status = raw.get("measurement_status")
        if status not in {"stated", "estimated", "unknown"}:
            status = "stated" if quantity else "unknown"
        if status == "unknown":
            quantity = None
        ingredients.append({"name": name, "quantity": quantity, "measurement_status": status})

    steps = []
    raw_steps = output.get("steps", [])
    if not isinstance(raw_steps, list) or not raw_steps:
        raw_steps = [{"instruction": "Follow the cooking video.", "needs_confirmation": True}]
    for index, raw in enumerate(raw_steps, start=1):
        if not isinstance(raw, dict):
            raw = {}
        instruction = str(raw.get("instruction", "")).strip() or "Follow the cooking video."
        start = max(0.0, min(duration, float(raw.get("start_seconds", (index - 1) * duration / len(raw_steps)))))
        end = max(start, min(duration, float(raw.get("end_seconds", index * duration / len(raw_steps)))))
        cue = raw.get("visual_cue")
        cue = str(cue).strip() if cue else None
        if cue and cue.lower() in {"none", "null", "unknown"}:
            cue = None
        steps.append(
            {
                "step": index,
                "instruction": instruction,
                "visual_cue": cue,
                "start_seconds": start,
                "end_seconds": end,
                "needs_confirmation": bool(raw.get("needs_confirmation", False)),
            }
        )
    for previous, current in pairwise(steps):
        current["start_seconds"] = max(current["start_seconds"], previous["start_seconds"])
        current["end_seconds"] = max(current["end_seconds"], current["start_seconds"])

    raw_analysis = output.get("analysis", {})
    if not isinstance(raw_analysis, dict):
        raw_analysis = {}
    observations = []
    for raw in raw_analysis.get("timestamped_observations", []):
        if not isinstance(raw, dict):
            continue
        observation = str(raw.get("observation", "")).strip()
        if not observation:
            continue
        start = max(0.0, min(duration, float(raw.get("start_seconds", 0))))
        end = max(start, min(duration, float(raw.get("end_seconds", start))))
        observations.append({"start_seconds": start, "end_seconds": end, "observation": observation})

    analysis = {
        "job_id": job_id,
        "video_actions": _string_list(raw_analysis.get("video_actions")),
        "gestures": _string_list(raw_analysis.get("gestures")),
        "utensils": _string_list(raw_analysis.get("utensils")),
        "ingredients_observed": _string_list(raw_analysis.get("ingredients_observed")),
        "cooking_cues": _string_list(raw_analysis.get("cooking_cues")),
        "timestamped_observations": observations,
    }
    title = str(output.get("title", "")).strip() or "Cooking recipe"
    recipe = Recipe.model_validate({"job_id": job_id, "title": title, "ingredients": ingredients, "steps": steps})
    return recipe, AnalysisResult.model_validate(analysis)


def _process(s3: Any, ddb: Any, job_id: str) -> None:
    active = {"video_analysis", "recipe_generation"}
    status = _get_json(s3, f"status/{job_id}.json") or {}
    if status.get("status") != "processing" or status.get("stage") not in active:
        return
    job = _get_job(ddb, job_id)
    if not job or job.get("status") != "processing" or job.get("stage") not in active:
        return
    now = int(time.time())
    if now > int(job.get("deadline", 0)) or now > int(job.get("ttl", 0)):
        return
    if not all(key in job for key in ("execution_arn", "object_etag", "key", "lock_pk", "pk")):
        return

    if _get_json(s3, f"recipes/{job_id}.json"):
        if _finish(ddb, job, "completed"):
            _mirror(s3, job_id, "completed", "recipe_generation")
        return
    if job["stage"] == "video_analysis":
        if not _claim(ddb, job):
            return
        job["stage"] = "recipe_generation"
        _log("claimed", job=job_id)

    try:
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            suffix = ".webm" if str(job["key"]).endswith(".webm") else ".mp4"
            video = directory / ("video" + suffix)
            s3.download_file(BUCKET, job["key"], str(video))
            transcript = _get_json(s3, f"transcripts/{job_id}.json")
            if not transcript:
                raise ValueError("Missing transcript")
            frames = _extract_frames(video, directory, MAX_FRAMES)
            duration = int(job.get("samples", 0)) / 16000
            evidence = f"Job {job_id}. Video duration {duration:.1f}s. Transcript: {_transcript_text(transcript)}"
            recipe, analysis = _normalize(_call_vlm(frames, evidence), job_id, duration)
            _put_json(s3, f"analysis/{job_id}.json", analysis.model_dump(), if_none_match=True)
            _put_json(s3, f"recipes/{job_id}.json", recipe.model_dump(), if_none_match=True)
        if _finish(ddb, job, "completed"):
            _mirror(s3, job_id, "completed", "recipe_generation")
        _log("completed", job=job_id)
    except Exception as exc:  # noqa: BLE001 - keep private evidence out of logs
        _log("failed", job=job_id, error=type(exc).__name__)
        _finish(ddb, job, "failed", code="RecipeGenerationFailed")
        _mirror(s3, job_id, "failed", "recipe_generation", "Job processing failed")


def main() -> None:
    _log("worker_start", bucket=BUCKET, table=TABLE, region=REGION, vlm=VLM_URL)
    s3 = _s3()
    ddb = _ddb()
    while True:
        try:
            for job_id in _candidate_jobs(s3):
                try:
                    _process(s3, ddb, job_id)
                except Exception as exc:  # noqa: BLE001 - one bad job must not stop polling
                    _log("job_error", job=job_id, error=type(exc).__name__)
        except Exception as exc:  # noqa: BLE001 - transient S3 errors must not stop polling
            _log("scan_error", error=type(exc).__name__)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
